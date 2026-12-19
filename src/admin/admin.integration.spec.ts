import { loginForLeague } from '../../test/league-login';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import * as argon2 from 'argon2';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';

const isolated =
  process.env.AUTH_TEST_DB === '1' && /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '');
(isolated ? describe : describe.skip)('Admin with invitation-only access', () => {
  let app: INestApplication;
  let store: DatabaseService;
  const email = () => randomUUID() + '@example.test';
  const adminEmail = email();
  const password = randomUUID();
  const tokens = new Map<string, string>();
  let fail = false;
  const mailer = {
    async sendOwnership(to: string, _name: string, token: string) {
      if (!fail) tokens.set(to, token);
      return !fail;
    },
    async sendStaff(to: string, _name: string, token: string) {
      tokens.set(to, token);
      return true;
    },
    async sendInvitation(to: string, _name: string, _by: string, token: string) {
      tokens.set(to, token);
    },
    async notice() {},
  };
  const api = () => request(app.getHttpServer());
  const login = async () =>
    'Bearer ' + (await api().post('/admin/auth/login').send({ email: adminEmail, password }).expect(200)).body.token;
  beforeAll(async () => {
    process.env.INVITE_ONLY = 'true';
    process.env.AUTH_JWT_SECRET = randomUUID();
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthMailer)
      .useValue(mailer)
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    store = module.get(DatabaseService);
    await store.db
      .insertInto('auth.admin_accounts')
      .values({ name: 'Test administrator', email: adminEmail, password_hash: await argon2.hash(password) })
      .execute();
  });
  afterAll(async () => {
    await app?.close();
  });
  it('rejects public registration and missing/expired/revoked sessions', async () => {
    await api().post('/auth/register').send({ email: email(), password }).expect(403);
    await api().get('/admin/dashboard').expect(401);
    const auth = await login();
    await api().get('/auth/me').set('Authorization', auth).expect(401);
    await api().post('/admin/auth/logout').set('Authorization', auth).expect(200);
    await api().get('/admin/auth/me').set('Authorization', auth).expect(401);
  });
  it('enforces reauthentication, password rotation, expiration and disabling', async () => {
    const other = await login(),
      auth = await login();
    const id = (await api().get('/admin/auth/me').set('Authorization', auth)).body.admin.id;
    const db = store.db;
    await db
      .updateTable('auth.admin_sessions')
      .set({ confirmed_at: new Date(0) })
      .where('admin_id', '=', id)
      .execute();
    await api()
      .post('/admin/organizations/' + randomUUID() + '/archive')
      .set('Authorization', auth)
      .expect(403);
    await api().post('/admin/auth/reauthenticate').set('Authorization', auth).send({ password }).expect(200);
    const newPassword = randomUUID();
    await api()
      .post('/admin/auth/change-password')
      .set('Authorization', auth)
      .send({ currentPassword: password, newPassword })
      .expect(200);
    await api().get('/admin/auth/me').set('Authorization', other).expect(401);
    await api()
      .post('/admin/auth/change-password')
      .set('Authorization', auth)
      .send({ currentPassword: newPassword, newPassword: password })
      .expect(200);
    await db
      .updateTable('auth.admin_sessions')
      .set({ idle_expires_at: new Date(0) })
      .where('admin_id', '=', id)
      .execute();
    await api().get('/admin/auth/me').set('Authorization', auth).expect(401);
    const disabled = await login();
    await db.updateTable('auth.admin_accounts').set({ enabled: false }).where('id', '=', id).execute();
    await api().get('/admin/auth/me').set('Authorization', disabled).expect(401);
    await db.updateTable('auth.admin_accounts').set({ enabled: true }).where('id', '=', id).execute();
  }, 15000);
  it('rejects expired or revoked onboarding without creating a user', async () => {
    const admin = await login(),
      address = email();
    const invite = (
      await api()
        .post('/admin/invitations')
        .set('Authorization', admin)
        .send({ email: address, organizationName: 'Expired' })
        .expect(201)
    ).body;
    const register = () =>
      api()
        .post('/invitations/register')
        .send({ token: tokens.get(address), password, name: 'Expired' })
        .expect(409);
    await store.db
      .updateTable('league.organization_invitations')
      .set({ expires_at: new Date(0) })
      .where('id', '=', invite.id)
      .execute();
    await register();
    await api()
      .post('/admin/invitations/' + invite.id + '/resend')
      .set('Authorization', admin)
      .send({})
      .expect(201);
    await api()
      .post('/admin/invitations/' + invite.id + '/revoke')
      .set('Authorization', admin)
      .expect(201);
    await register();
    expect(
      await store.db.selectFrom('auth.users').select('id').where('email', '=', address).executeTakeFirst(),
    ).toBeUndefined();
  });
  it('onboards once, isolates accounts, protects scoring and transfers ownership', async () => {
    const admin = await login();
    const post = (path: string, body: object = {}, auth = admin) =>
      api().post(path).set('Authorization', auth).send(body);
    const get = (path: string, auth = admin) => api().get(path).set('Authorization', auth);
    const owner = email(),
      next = email(),
      keeper = email();
    const invite = { organizationName: 'Onboarding ' + randomUUID(), email: owner };
    fail = true;
    const first = (await post('/admin/invitations', invite).expect(201)).body;
    expect(first.deliveryStatus).toBe('failed');
    fail = false;
    await post('/admin/invitations', invite).expect(409);
    expect(
      (await get('/admin/organizations?search=' + encodeURIComponent(invite.organizationName)).expect(200)).body.total,
    ).toBe(0);
    const resend = () => post('/admin/invitations/' + first.id + '/resend').expect(201);
    await resend();
    const old = tokens.get(owner);
    await resend();
    await api().post('/invitations/register').send({ token: old, password, name: 'Old' }).expect(404);
    const register = (to: string) =>
      api()
        .post('/invitations/register')
        .send({ token: tokens.get(to), password, name: 'Person' });
    const raced = await Promise.all([register(owner), register(owner)]);
    expect(raced.map((r) => r.status).sort()).toEqual([201, 409]);
    const id = raced.find((r) => r.status === 201)!.body.organizationId;
    const signIn = async (to: string) =>
      'Bearer ' + (await loginForLeague(app.getHttpServer(), { email: to, password })).body.accessToken;
    const auth = await signIn(owner);
    await get('/admin/users', auth).expect(401);
    await post('/league/organizations', { name: 'Unauthorized' }, auth).expect(403);
    const org = '/league/organizations/' + id;
    const manage = '/admin/organizations/' + id;
    const league = (await post(org + '/leagues', { name: 'Demo' }, auth).expect(201)).body.id;
    const published = await api()
      .patch('/league/leagues/' + league + '/publication')
      .set('Authorization', auth)
      .send({ published: true })
      .expect(200);
    const publicPath = '/public/leagues/' + published.body.slug;
    await post('/league/leagues/' + league + '/invitations', { email: keeper, role: 'timekeeper' }, auth).expect(201);
    expect((await register(keeper).expect(201)).body).toMatchObject({ type: 'scorekeeper', role: 'timekeeper', leagueId: league });
    const score = await signIn(keeper);
    await post(manage + '/archive').expect(201);
    await get('/league/leagues/' + league + '/scorekeepers', auth).expect(404);
    await post('/league/leagues/' + league + '/archive', {}, auth).expect(404);
    await post(manage + '/restore').expect(201);
    await post(manage + '/suspend', { reason: 'Manual review' }).expect(201);
    await api().get(publicPath).expect(200);
    await get(org, auth).expect(403);
    await get('/league/leagues/' + league, auth).expect(403);
    expect((await get('/league/scorekeeping/games', score).expect(200)).body.suspendedCount).toBe(1);
    await post(manage + '/transfer', { email: next }).expect(201);
    await post(manage + '/archive').expect(201);
    await api().get(publicPath).expect(404);
    await get(org, auth).expect(404);
    await get('/league/leagues/' + league, auth).expect(404);
    await post('/league/leagues/' + league + '/archive', {}, auth).expect(404);
    await register(next).expect(409);
    await post(manage + '/restore').expect(201);
    await api().get(publicPath).expect(200);
    expect((await get(manage).expect(200)).body.status).toBe('suspended');
    await post(manage + '/reactivate').expect(201);
    await post(manage + '/transfer', { email: next }).expect(201);
    await get(org, auth).expect(200);
    await post('/invitations/accept', { token: tokens.get(next) }, auth).expect(409);
    await register(next).expect(201);
    await get(org, auth).expect(404);
    const successor = await signIn(next);
    await post(org + '/staff/invitations', { email: owner }, successor).expect(201);
    await post('/invitations/accept', { token: tokens.get(owner) }, auth).expect(201);
    const access = (await get(manage + '/access').expect(200)).body;
    expect(access.administrators).toEqual([expect.objectContaining({ email: owner })]);
    const userId = access.administrators[0].userId;
    const users = (await get('/admin/users?role=admin&search=' + encodeURIComponent(owner)).expect(200)).body;
    expect(users.items).toEqual([expect.objectContaining({ id: userId, administratorCount: 1, organizationCount: 0 })]);
    expect((await get('/admin/users/' + userId).expect(200)).body.administrations).toEqual([expect.objectContaining({ id })]);
    await get(org, successor).expect(200);
    await post('/admin/invitations', { ...invite, organizationName: 'Another', email: next }).expect(201);
    await post('/invitations/accept', { token: tokens.get(next) }, successor).expect(201);
    expect((await get('/league/organizations', successor)).body).toHaveLength(2);
    for (const path of [
      manage + '/access',
      manage + '/leagues',
      '/admin/users?role=owner',
      '/admin/dashboard',
      '/admin/invitations?status=accepted',
      '/admin/activity?organizationId=' + id,
    ]) {
      const body = (await get(path).expect(200)).body;
      expect(JSON.stringify(body)).not.toMatch(/password_hash|token_hash/);
    }
  }, 30000);
});
