import { jest } from '@jest/globals';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DirectoryService } from '../admin/directory.service';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';

const isolated =
  process.env.AUTH_TEST_DB === '1' && /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '');
(isolated ? describe : describe.skip)('error monitoring in the isolated database', () => {
  let app: INestApplication;
  let db: DatabaseService['db'];
  let user: string, admin: string;
  const notices: { to: string; subject: string; text: string }[] = [];
  const password = randomUUID();
  const email = () => randomUUID() + '@example.test';
  const api = () => request(app.getHttpServer());
  const report = (auth: string, body: object) => api().post('/support/errors').set('Authorization', auth).send(body);
  const page = () => '/scorekeeping/games/' + randomUUID() + '/clock';

  beforeAll(async () => {
    process.env.AUTH_JWT_SECRET = randomUUID();
    process.env.ERROR_ALERT_EMAIL = 'operator@example.test';
    process.env.ADMIN_PORTAL_URL = 'http://localhost:3103';
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthMailer)
      .useValue({ notice: async (to: string, subject: string, text: string) => void notices.push({ to, subject, text }) })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    db = module.get(DatabaseService).db;
    await db.deleteFrom('auth.error_events').execute();
    const password_hash = await argon2.hash(password);
    const address = email();
    await db.insertInto('auth.users').values({ id: randomUUID(), email: address, password_hash, email_verified: true }).execute();
    user = 'Bearer ' + (await api().post('/auth/login').send({ email: address, password }).expect(200)).body.accessToken;
    const operator = await db
      .insertInto('auth.admin_accounts')
      .values({ name: 'Test operator', email: email(), password_hash })
      .returning('email')
      .executeTakeFirstOrThrow();
    admin = 'Bearer ' + (await api().post('/admin/auth/login').send({ email: operator.email, password }).expect(200)).body.token;
  });
  afterAll(async () => {
    delete process.env.ERROR_ALERT_EMAIL;
    delete process.env.ADMIN_PORTAL_URL;
    await app?.close();
  });

  it('reports liveness and database readiness without caching', async () => {
    const live = await api().get('/health').expect(200);
    expect(live.body).toEqual({ status: 'ok' });
    const ready = await api().get('/health/ready').expect(200);
    expect(ready.body).toEqual({ status: 'ok', database: 'ok' });
    expect(ready.headers['cache-control']).toBe('no-store');
  });

  it('groups page errors from signed-in users and alerts the operator once per group', async () => {
    const body = { name: 'TypeError', message: 'Cannot read properties of undefined (reading 12)', page: page() };
    await api().post('/support/errors').send(body).expect(401);
    await report(admin, body).expect(401);
    await report(user, { ...body, page: body.page + '?tab=clock' }).expect(400);
    await report(user, { ...body, extra: true }).expect(400);
    const first = (await report(user, body).expect(201)).body.reference;
    const second = (await report(user, { ...body, message: 'Cannot read properties of undefined (reading 99)', page: page() }).expect(201)).body.reference;
    expect(second).toBe(first);
    expect(first).toMatch(/^ERR-[0-9A-F]{8}$/);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ to: 'operator@example.test', subject: `[Shotclock] New error: TypeError (${first})` });
    expect(notices[0].text).toContain('http://localhost:3103/system?reference=' + first);
    expect(notices[0].text).toContain('Where: /scorekeeping/games/:id/clock');
  });

  it('lets the operator find, resolve and see the return of an error group', async () => {
    const body = { name: 'RangeError', message: 'Invalid time value', page: '/manage/games' };
    const reference = (await report(user, body).expect(201)).body.reference;
    await api().get('/admin/errors').set('Authorization', user).expect(401);
    const open = (await api().get('/admin/errors?reference=' + reference).set('Authorization', admin).expect(200)).body;
    expect(open.items).toHaveLength(1);
    const [group] = open.items;
    expect(group).toMatchObject({ reference, source: 'organizer', route: '/manage/games', count: 1, resolved_at: null });
    expect(group).not.toHaveProperty('fingerprint');
    await api().get('/admin/errors?status=closed').set('Authorization', admin).expect(400);

    await api().post(`/admin/errors/${group.id}/resolve`).set('Authorization', admin).expect(200);
    await api().post(`/admin/errors/${group.id}/resolve`).set('Authorization', admin).expect(409);
    await api().post(`/admin/errors/${randomUUID()}/resolve`).set('Authorization', admin).expect(404);
    const resolved = (await api().get('/admin/errors?status=resolved&reference=' + reference).set('Authorization', admin).expect(200)).body;
    expect(resolved.items[0]).toMatchObject({ reference, resolved_by: 'Test operator' });
    const audits = await db.selectFrom('auth.admin_activity_logs').select('metadata').where('action', '=', 'error_resolve').execute();
    expect(audits.map((row) => row.metadata)).toContainEqual({ errorId: group.id, reference });

    notices.length = 0;
    await report(user, body).expect(201);
    const reopened = (await api().get('/admin/errors?reference=' + reference).set('Authorization', admin).expect(200)).body.items[0];
    expect(reopened).toMatchObject({ count: 2, resolved_at: null, resolved_by: null });
    expect(notices.map((notice) => notice.subject)).toEqual([`[Shotclock] Error returned: RangeError (${reference})`]);
  });

  it('answers an unexpected API failure with a reference matching a sanitized group', async () => {
    jest.spyOn(app.get(DirectoryService), 'dashboard').mockRejectedValueOnce(new Error('Synthetic failure for owner@example.com'));
    const failed = await api().get('/admin/dashboard').set('Authorization', admin).expect(500);
    expect(failed.body).toEqual({ statusCode: 500, message: 'Internal server error', reference: expect.stringMatching(/^ERR-/) });
    let group: { route: string; message: string; status: number | null; source: string } | undefined;
    for (let attempt = 0; attempt < 20 && !group; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      group = (await api().get('/admin/errors?reference=' + failed.body.reference).set('Authorization', admin)).body.items?.[0];
    }
    expect(group).toMatchObject({ source: 'api', route: 'GET /admin/dashboard', status: 500, message: 'Synthetic failure for [email]' });
  });

  it('summarizes system health for the operator only', async () => {
    await api().get('/admin/system').set('Authorization', user).expect(401);
    const system = (await api().get('/admin/system').set('Authorization', admin).expect(200)).body;
    expect(system).toMatchObject({
      database: { ok: true, latencyMs: expect.any(Number) },
      latestMigration: expect.stringMatching(/^\d+_\w+$/),
      openErrors: expect.any(Number),
      uptimeSeconds: expect.any(Number),
    });
    expect(system.openErrors).toBeGreaterThanOrEqual(2);
  });
});
