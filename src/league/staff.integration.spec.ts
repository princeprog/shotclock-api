import { loginForLeague } from '../../test/league-login';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';

const databaseTests = process.env.AUTH_TEST_DB === '1' && /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '') ? describe : describe.skip;

databaseTests('organization staff', () => {
  let app: INestApplication;
  const emails: { email: string; token: string }[] = [];
  const invitations: { email: string; token: string }[] = [];
  beforeAll(async () => {
    // Exercise the existing pre-cutover flow on the disposable database.
    process.env.INVITE_ONLY = 'false';
    process.env.AUTH_JWT_SECRET = 'integration-test-secret-with-at-least-32-bytes';
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AuthMailer).useValue({
      send: async (email: string, _purpose: string, token: string) => { emails.push({ email, token }); },
      notice: async () => {},
      sendStaff: async (email: string, _organization: string, token: string) => { invitations.push({email, token}); return true; },
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(async () => { await app?.close(); });
  async function account(email = `${randomUUID()}@example.test`) {
    const password = 'correct-horse-battery-123';
    await request(app.getHttpServer()).post('/auth/register').send({ email, password }).expect(200);
    await request(app.getHttpServer()).post('/auth/verify-email').send({ token: emails.find((e) => e.email === email)!.token }).expect(200);
    return { email, auth: `Bearer ${(await loginForLeague(app.getHttpServer(), { email, password })).body.accessToken}` };
  }
  const latest = (email: string) => [...invitations].reverse().find((item) => item.email === email)!.token;

  it('enforces owner boundaries across invitations, league writes, staff activity and immediate revocation', async () => {
    const owner = await account(), manager = await account(), stranger = await account();
    const post = (url: string, body: object, auth = owner.auth) => request(app.getHttpServer()).post(url).set('Authorization', auth).send(body);
    const get = (url: string, auth = owner.auth) => request(app.getHttpServer()).get(url).set('Authorization', auth);
    const patch = (url: string, body: object, auth = manager.auth) => request(app.getHttpServer()).patch(url).set('Authorization', auth).send(body);
    const del = (url: string, auth = owner.auth) => request(app.getHttpServer()).delete(url).set('Authorization', auth);
    const org = (await post('/league/organizations', { name: 'Staff test' }).expect(201)).body;
    const other = (await post('/league/organizations', { name: 'Other' }).expect(201)).body;
    const root = `/league/organizations/${org.id}`;
    const staff = root + '/staff', invites = staff + '/invitations';
    await get(staff, stranger.auth).expect(404);
    await post(invites, { email: owner.email }).expect(400);
    const item = (await post(invites, { email: manager.email.toUpperCase() }).expect(201)).body;
    expect(item.deliveryStatus).toBe('sent');
    const old = latest(manager.email);
    await post(invites + '/' + item.id + '/resend', {}).expect(201);
    const token = latest(manager.email);
    expect(token).not.toBe(old);
    await post('/invitations/lookup', { token: old }).expect(404);
    expect((await post('/invitations/lookup', { token }).expect(201)).body).toMatchObject({ type: 'staff', role: 'admin', status: 'pending' });
    await post('/invitations/accept', { token }, stranger.auth).expect(409);
    await post('/invitations/accept', { token }, manager.auth).expect(201);
    await post('/invitations/accept', { token }, manager.auth).expect(409);
    const orgs = (await get('/league/organizations', manager.auth).expect(200)).body;
    expect(orgs).toEqual([expect.objectContaining({ id: org.id, role: 'admin', capabilities: expect.objectContaining({ publish: false }) })]);
    await get('/league/organizations/' + other.id, manager.auth).expect(404);
    await get(staff, manager.auth).expect(403);
    await post(invites, { email: stranger.email }, manager.auth).expect(403);
    await patch(root, { name: 'Renamed' }).expect(403);
    const league = (await post(root + '/leagues', { name: 'Friday' }, manager.auth).expect(201)).body;
    const link = '/league/leagues/' + league.id;
    await patch(link + '/publication', { published: true }).expect(403);
    const season = (await post(link + '/seasons', { name: 'Winter', startDate: '2026-01-01' }, manager.auth).expect(201)).body.id;
    const division = (await get('/league/seasons/' + season + '/divisions',manager.auth)).body[0].id;
    for (const name of ['West','East']) await post(link + '/teams',{name,seasonId:season,divisionId:division},manager.auth).expect(201);
    const teams = (await get('/league/seasons/' + season + '/teams?divisionId=' + division)).body;
    await post('/league/seasons/' + season + '/status',{status:'active'},manager.auth).expect(201);
    const db = app.get(DatabaseService).db;
    const game = await db.insertInto('league.games').values({season_id:season,division_id:division,status:'scheduled',
      home_season_team_id:teams[0].id,away_season_team_id:teams[1].id}).returning('id').executeTakeFirstOrThrow();
    const live = '/league/games/' + game.id + '/live';
    const deviceId = randomUUID();
    await post(live + '/start',{deviceId,periodCount:4,periodMinutes:10,overtimeMinutes:5,bonusFouls:4},manager.auth).expect(201);
    await get(link + '/scorekeepers', manager.auth).expect(200);
    const player = (await post(root + '/players', { firstName: 'Pat', lastName: 'Test', dateOfBirth: '2002-05-21' }, manager.auth).expect(201)).body;
    await del(root + '/players/' + player.id, manager.auth).expect(403);
    const member = (await get(staff).expect(200)).body.members[0];
    expect(member.email).toBe(manager.email);
    await del(staff + '/' + member.id, manager.auth).expect(403);
    expect((await get(root + '/activity', manager.auth).expect(200)).body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'staff.accepted' }), expect.objectContaining({ action: 'league.created' }),
    ]));
    await db.insertInto('league.league_members').values({league_id:league.id,user_id:member.userId,role:'timekeeper'}).execute();
    await del(staff + '/' + member.id).expect(200);
    const state = await db.selectFrom('league.game_live_states').selectAll().where('game_id','=',game.id).executeTakeFirstOrThrow();
    expect(state.scorer_user_id).toBeNull();
    await post(live + '/claim',{deviceId},manager.auth).expect(403);
    const assignments = (await get('/league/scorekeeping/games', manager.auth).expect(200)).body.leagues;
    expect(assignments).toEqual([expect.objectContaining({ id:league.id, role:'timekeeper' })]);
    await get(root + '/activity', manager.auth).expect(404);
    await get(link + '/seasons', manager.auth).expect(404);
    expect((await get('/league/organizations', manager.auth).expect(200)).body).toEqual([]);
  });

  it('supports registration and forbids cancelled or expired invitation use', async () => {
    const owner = await account();
    const post = (url: string, body: object) => request(app.getHttpServer()).post(url).set('Authorization', owner.auth).send(body);
    const org = (await post('/league/organizations', {name:'New admins'}).expect(201)).body;
    const path = '/league/organizations/' + org.id + '/staff/invitations';
    const email = randomUUID() + '@example.test';
    const invite = (await post(path, {email}).expect(201)).body;
    await app.get(DatabaseService).db.updateTable('league.organization_staff_invitations').set({expires_at:new Date(0)}).where('id','=',invite.id).execute();
    const register = () => post('/invitations/register', { token: latest(email), name: 'New manager', password: 'test-only-long-random-string' });
    await register().expect(409);
    await request(app.getHttpServer()).delete(path + '/' + invite.id).set('Authorization', owner.auth).expect(200);
    await register().expect(409);
    await post(path, {email}).expect(201);
    expect((await register().expect(201)).body).toMatchObject({ organizationId: org.id, type: 'staff' });
    await register().expect(409);
  });
});
