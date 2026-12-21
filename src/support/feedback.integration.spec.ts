import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';

const isolated =
  process.env.AUTH_TEST_DB === '1' && /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '');
(isolated ? describe : describe.skip)('pilot feedback in the isolated database', () => {
  let app: INestApplication;
  let db: DatabaseService['db'];
  let owner: string, official: string, stranger: string, admin: string;
  let ownerEmail: string, organizationId: string;
  const notices: { to: string; subject: string; text: string }[] = [];
  const password = randomUUID();
  const email = () => randomUUID() + '@example.test';
  const api = () => request(app.getHttpServer());
  const send = (auth: string, body: object) => api().post('/support/feedback').set('Authorization', auth).send(body);
  const history = async (auth: string) => (await api().get('/support/feedback').set('Authorization', auth).expect(200)).body;
  const update = (id: string, body: object) => api().post(`/admin/feedback/${id}/update`).set('Authorization', admin).send(body);
  const comment = (auth: string, id: string, body: string) =>
    api().post(`/support/feedback/${id}/comments`).set('Authorization', auth).send({ body });
  const problem = {
    kind: 'problem',
    impact: 'blocking',
    summary: 'Clock froze during the second quarter',
    details: 'The game clock stopped updating on the venue tablet.',
    context: { page: '/scorekeeping/games/' + randomUUID() + '/clock', browser: 'Synthetic tablet', viewport: '1280x800', online: false, errorReference: 'ERR-0A1B2C3D' },
  };

  beforeAll(async () => {
    process.env.AUTH_JWT_SECRET = randomUUID();
    process.env.FEEDBACK_NOTIFY_EMAIL = 'support@example.test';
    process.env.ADMIN_PORTAL_URL = 'http://localhost:3103';
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthMailer)
      .useValue({ notice: async (to: string, subject: string, text: string) => void notices.push({ to, subject, text }) })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    db = module.get(DatabaseService).db;
    const password_hash = await argon2.hash(password);
    const login = async (address: string) => {
      const id = randomUUID();
      await db.insertInto('auth.users').values({ id, email: address, password_hash, email_verified: true }).execute();
      const token = (await api().post('/auth/login').send({ email: address, password }).expect(200)).body.accessToken;
      return { id, auth: 'Bearer ' + token };
    };
    ownerEmail = email();
    const ownerAccount = await login(ownerEmail);
    const officialAccount = await login(email());
    owner = ownerAccount.auth;
    official = officialAccount.auth;
    stranger = (await login(email())).auth;
    organizationId = (
      await db.insertInto('league.organizations').values({ name: 'Feedback test league office', owner_user_id: ownerAccount.id }).returning('id').executeTakeFirstOrThrow()
    ).id;
    const league = await db.insertInto('league.leagues').values({ name: 'Pilot league', organization_id: organizationId }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('league.league_members').values({ league_id: league.id, user_id: officialAccount.id, role: 'timekeeper' }).execute();
    const operator = await db
      .insertInto('auth.admin_accounts')
      .values({ name: 'Support operator', email: email(), password_hash })
      .returning('email')
      .executeTakeFirstOrThrow();
    admin = 'Bearer ' + (await api().post('/admin/auth/login').send({ email: operator.email, password }).expect(200)).body.token;
  });
  afterAll(async () => {
    delete process.env.FEEDBACK_NOTIFY_EMAIL;
    delete process.env.ADMIN_PORTAL_URL;
    await app?.close();
  });
  beforeEach(() => (notices.length = 0));

  it('validates submissions and links an organization only for its members', async () => {
    await api().post('/support/feedback').send(problem).expect(401);
    await send(admin, problem).expect(401);
    await send(owner, { ...problem, kind: 'suggestion' }).expect(400);
    await send(owner, { ...problem, summary: 'Hi' }).expect(400);
    await send(owner, { ...problem, submitterId: randomUUID() }).expect(400);
    await send(owner, { ...problem, context: { ...problem.context, cookie: 'x' } }).expect(400);
    await send(owner, { ...problem, context: { ...problem.context, page: '/manage/teams?search=Jane' } }).expect(400);

    const created = (await send(owner, { ...problem, organizationId }).expect(201)).body;
    expect(created).toMatchObject({ status: 'new', reference: expect.stringMatching(/^FB-[0-9A-F]{8}$/) });
    const outsider = (await send(stranger, { ...problem, organizationId }).expect(201)).body;
    const helper = (await send(official, { kind: 'question', summary: 'How do I pair a display?', details: 'Before tipoff', organizationId }).expect(201)).body;
    const stored = await db.selectFrom('auth.feedback').select(['id', 'organization_id', 'context']).where('id', 'in', [created.id, outsider.id, helper.id]).execute();
    const byId = Object.fromEntries(stored.map((row) => [row.id, row]));
    expect(byId[created.id].organization_id).toBe(organizationId);
    expect(byId[outsider.id].organization_id).toBeNull();
    expect(byId[helper.id].organization_id).toBe(organizationId);
    expect(byId[created.id].context).toEqual(problem.context);

    const alert = notices.find((notice) => notice.text.includes(created.reference))!;
    expect(alert).toMatchObject({ to: 'support@example.test', subject: '[Shotclock] Problem (blocking): ' + problem.summary });
    expect(alert.text).toContain('Organization: Feedback test league office');
    expect(alert.text).toContain('http://localhost:3103/feedback?reference=' + created.reference);
    expect(alert.text).not.toContain(problem.details);
  });

  it('lets the operator triage, reply and close while the submitter sees only public updates', async () => {
    const { id, reference } = (await send(owner, { ...problem, organizationId }).expect(201)).body;
    await api().get('/admin/feedback').set('Authorization', owner).expect(401);
    await api().get('/admin/feedback?view=everything').set('Authorization', admin).expect(400);
    const waiting = (await api().get('/admin/feedback?priority=none&reference=' + reference).set('Authorization', admin).expect(200)).body;
    expect(waiting.items).toEqual([
      expect.objectContaining({ id, reference, kind: 'problem', impact: 'blocking', organization: 'Feedback test league office', submitter: ownerEmail, awaiting_operator: true }),
    ]);

    await update(id, {}).expect(400);
    await update(id, { status: 'archived' }).expect(400);
    await update(randomUUID(), { note: 'Missing' }).expect(404);
    await update(id, { priority: 'urgent', note: 'Check the venue tablet firmware' }).expect(200);
    expect(notices.filter((notice) => notice.to === ownerEmail)).toEqual([]);
    let mine = (await history(owner)).items.find((item: { id: string }) => item.id === id);
    expect(mine.events).toEqual([]);
    expect(mine).not.toHaveProperty('priority');

    const reply = 'Thanks. We reproduced it and are fixing it this week.';
    const planned = (await update(id, { status: 'planned', reply }).expect(200)).body;
    expect(planned).toMatchObject({ status: 'planned', priority: 'urgent', awaiting_operator: false, reference });
    const email = notices.find((notice) => notice.to === ownerEmail)!;
    expect(email.subject).toBe(`Shotclock replied to your feedback (${reference})`);
    expect(email.text).toContain('Status: Planned');
    expect(email.text).toContain(reply);
    expect(email.text).toMatch(/\/feedback#your-feedback$/);
    mine = (await history(owner)).items.find((item: { id: string }) => item.id === id);
    expect(mine.events.map((event: { kind: string; status: string | null; body: string | null }) => [event.kind, event.status, event.body])).toEqual([
      ['change', 'planned', null],
      ['reply', null, reply],
    ]);
    expect(JSON.stringify(mine)).not.toContain('firmware');

    const detail = (await api().get('/admin/feedback/' + id).set('Authorization', admin).expect(200)).body;
    expect(detail).toMatchObject({ details: problem.details, context: problem.context, submitter: ownerEmail, priority: 'urgent' });
    expect(detail.events.map((event: { kind: string; operator: string | null }) => [event.kind, event.operator])).toEqual([
      ['change', 'Support operator'],
      ['note', 'Support operator'],
      ['change', 'Support operator'],
      ['reply', 'Support operator'],
    ]);
    const audits = await db.selectFrom('auth.admin_activity_logs').select(['metadata', 'organization_id']).where('action', '=', 'feedback_update').execute();
    expect(audits).toContainEqual({ organization_id: organizationId, metadata: { feedbackId: id, status: 'planned', replied: true } });
    expect((await api().get('/admin/feedback?reference=' + reference).set('Authorization', admin).expect(200)).body.items).toEqual([]);
    expect((await api().get('/admin/feedback?view=open&reference=' + reference).set('Authorization', admin).expect(200)).body.items).toHaveLength(1);
  });

  it('accepts follow-up comments from the submitter until the feedback is closed', async () => {
    const { id, reference } = (await send(owner, { kind: 'suggestion', summary: 'Show fouls on the venue board', details: 'Parents asked for it.' }).expect(201)).body;
    await update(id, { reply: 'Good idea. Which division?' }).expect(200);
    await comment(stranger, id, 'Not mine').expect(404);
    await comment(owner, id, '   ').expect(400);
    notices.length = 0;
    await comment(owner, id, 'The under-14 division.').expect(201);
    expect(notices.map((notice) => notice.subject)).toEqual([`[Shotclock] New comment on ${reference}: Show fouls on the venue board`]);
    const queue = (await api().get('/admin/feedback?reference=' + reference).set('Authorization', admin).expect(200)).body;
    expect(queue.items[0]).toMatchObject({ awaiting_operator: true });

    await update(id, { status: 'resolved', reply: 'Added in today’s update.' }).expect(200);
    await comment(owner, id, 'Thanks!').expect(409);
    const closed = (await history(owner)).items.find((item: { id: string }) => item.id === id);
    expect(closed).toMatchObject({ status: 'resolved', closed_at: expect.any(String) });
    expect(closed.events.map((event: { kind: string; author: string }) => event.kind + ':' + event.author)).toEqual([
      'reply:operator',
      'comment:submitter',
      'change:operator',
      'reply:operator',
    ]);

    await update(id, { status: 'reviewing' }).expect(200);
    await comment(owner, id, 'It still hides fouls in overtime.').expect(201);
    expect((await history(stranger)).items.some((item: { id: string }) => item.id === id)).toBe(false);
  });

  it('counts feedback awaiting a reply on the dashboard and limits submissions per account', async () => {
    const dashboard = (await api().get('/admin/dashboard').set('Authorization', admin).expect(200)).body;
    expect(dashboard).toMatchObject({ feedbackAwaiting: expect.any(Number), openErrors: expect.any(Number) });
    expect(dashboard.feedbackAwaiting).toBeGreaterThanOrEqual(1);

    const busy = 'Bearer ' + (await (async () => {
      const address = email();
      await db.insertInto('auth.users').values({ id: randomUUID(), email: address, password_hash: await argon2.hash(password), email_verified: true }).execute();
      return (await api().post('/auth/login').send({ email: address, password }).expect(200)).body.accessToken;
    })());
    const idea = { kind: 'suggestion', summary: 'Another idea', details: 'Details' };
    for (let count = 0; count < 10; count++) await send(busy, idea).expect(201);
    const limited = await send(busy, idea).expect(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});
