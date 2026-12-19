import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';
import { WebsiteRevalidationService } from '../public/website-revalidation.service';
import { versions } from './privacy.dto';

const isolated =
  process.env.AUTH_TEST_DB === '1' && /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '');
(isolated ? describe : describe.skip)('privacy in the isolated database', () => {
  let app: INestApplication;
  let db: DatabaseService['db'];
  let owner: string, stranger: string, admin: string, adminId: string;
  const ownerId = randomUUID(),
    strangerId = randomUUID();
  const password = randomUUID();
  const email = () => randomUUID() + '@example.test';
  const api = () => request(app.getHttpServer());
  const post = (url: string, auth: string, body: object) => api().post(url).set('Authorization', auth).send(body);
  const get = (url: string, auth: string) => api().get(url).set('Authorization', auth);
  const review = (id: string, body: object) => post('/admin/privacy-requests/' + id + '/review', admin, body);
  const verify = {
    action: 'verify',
    method: 'known_contact',
    confirmed: true,
    note: 'Authority checked independently',
  };
  const restrict = { action: 'restrict', note: 'No additional public use' };
  const resolution = 'Identifying information removed from the selected organization.';
  const anonymize = {
    action: 'anonymize',
    confirmed: true,
    note: 'Keep final scores for a pending dispute',
    resolution,
  };
  const refreshes: string[] = [];

  beforeAll(async () => {
    process.env.AUTH_JWT_SECRET = randomUUID();
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthMailer)
      .useValue({})
      .overrideProvider(WebsiteRevalidationService)
      .useValue({
        snapshot(_method: string, path: string) {
          return path;
        },
        afterWrite(path: string) {
          refreshes.push(path);
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    db = module.get(DatabaseService).db;
    const password_hash = await argon2.hash(password);
    const login = async (id: string) => {
      const address = email();
      await db.insertInto('auth.users').values({ id, email: address, password_hash, email_verified: true }).execute();
      return (
        'Bearer ' + (await api().post('/auth/login').send({ email: address, password }).expect(200)).body.accessToken
      );
    };
    owner = await login(ownerId);
    stranger = await login(strangerId);
    const operator = await db
      .insertInto('auth.admin_accounts')
      .values({ name: 'Test operator', email: email(), password_hash })
      .returning(['id', 'email'])
      .executeTakeFirstOrThrow();
    adminId = operator.id;
    admin =
      'Bearer ' +
      (await api().post('/admin/auth/login').send({ email: operator.email, password }).expect(200)).body.token;
  });
  afterAll(async () => {
    await app?.close();
  });

  it('requires the exact versions for this session and records concurrent acknowledgements once', async () => {
    const path = '/privacy/acceptance';
    await api().get(path).expect(401);
    await get(path, admin).expect(401);
    await db
      .insertInto('auth.legal_acceptances')
      .values({ user_id: ownerId, terms_version: '2026-12-19-draft.1', notice_version: '2026-12-19-draft.1' })
      .execute();
    expect((await get(path, owner).expect(200)).body.acceptedAt).toBeNull();
    await get('/league/organizations', owner).expect(403);
    const body = { ...versions, acceptTerms: true, acknowledgeNotice: true };
    await post(path, owner, { ...body, noticeVersion: '2026-12-19-draft.1' }).expect(409);
    await post(path, owner, { ...body, termsVersion: 'old' }).expect(409);
    await post(path, owner, { ...body, acknowledgeNotice: false }).expect(400);
    const [one, two] = await Promise.all([post(path, owner, body).expect(200), post(path, owner, body).expect(200)]);
    await get('/league/organizations', owner).expect(200);
    expect(one.body).toEqual({ ...versions, userId: ownerId, acceptedAt: expect.any(String) });
    expect(two.body).toEqual(one.body);
    expect((await get(path, stranger).expect(200)).body.acceptedAt).toBeNull();
  });

  it('separates administrator, requester, and unrelated sessions, and limits pre-verification replies', async () => {
    await get('/admin/privacy-requests', owner).expect(401);
    await get('/privacy/requests', admin).expect(401);
    const { id } = (await post('/privacy/requests', owner, { kind: 'access', details: 'My records' }).expect(201))
      .body;
    await review(id, { action: 'resolve', resolution, note: 'Premature resolution' }).expect(409);
    await review(id, { action: 'decline', note: 'Private verification note' }).expect(200);
    const own = (await get('/privacy/requests', owner).expect(200)).body.items[0];
    expect(own.status).toBe('declined');
    expect(own.resolution).toContain('could not verify');
    expect(JSON.stringify(own)).not.toContain('Private verification note');
    expect((await get('/privacy/requests', stranger).expect(200)).body.items).toEqual([]);
  });

  async function roster(playerId: string, user: string) {
    const org = await db
      .insertInto('league.organizations')
      .values({ name: 'Test league office', owner_user_id: user })
      .returning('id')
      .executeTakeFirstOrThrow();
    const link = { organization_id: org.id, player_id: playerId };
    await db.insertInto('league.organization_players').values(link).execute();
    const league = await db
      .insertInto('league.leagues')
      .values({ name: 'League', organization_id: org.id })
      .returning('id')
      .executeTakeFirstOrThrow();
    const season = await db
      .insertInto('league.seasons')
      .values({ name: 'Season', slug: 'season', league_id: league.id })
      .returning('id')
      .executeTakeFirstOrThrow();
    const division = await db
      .insertInto('league.divisions')
      .values({ name: 'Open', season_id: season.id })
      .returning('id')
      .executeTakeFirstOrThrow();
    const team = await db
      .insertInto('league.teams')
      .values({ name: 'Test', league_id: league.id })
      .returning('id')
      .executeTakeFirstOrThrow();
    const seasonTeam = await db
      .insertInto('league.season_teams')
      .values({ team_id: team.id, season_id: season.id, division_id: division.id, league_id: league.id })
      .returning('id')
      .executeTakeFirstOrThrow();
    const row = await db
      .insertInto('league.rosters')
      .values({ season_team_id: seasonTeam.id, season_id: season.id, player_id: playerId, jersey_number: 17 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const consent = await db
      .insertInto('league.publication_consents')
      .values({
        ...link,
        league_id: league.id,
        season_id: season.id,
        approved_fields: ['name'],
        authority: 'adult',
        evidence_reference: 'Synthetic reference',
        recorded_by: user,
        consent_date: new Date(),
        expires_at: new Date(Date.now() + 86400000),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { organizationId: org.id, rosterId: row.id, consentId: consent.id };
  }

  it('keeps a pre-existing restriction and other organizations intact through audited anonymization', async () => {
    const { id: playerId } = await db
      .insertInto('league.players')
      .values({
        first_name: 'Test',
        last_name: 'Shared',
        date_of_birth: '2000-01-01',
        position: 'center',
        user_id: strangerId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const local = await roster(playerId, ownerId);
    const other = await roster(playerId, strangerId);
    const originalBan = new Date('2025-01-01');
    await db
      .updateTable('league.organization_players')
      .set({ processing_restricted_at: originalBan })
      .where('organization_id', '=', local.organizationId)
      .execute();
    const payload = {
      kind: 'deletion',
      details: 'Remove local player identity',
      organizationId: local.organizationId,
      playerId,
    };
    await post('/privacy/requests', stranger, payload).expect(404);
    await post('/privacy/requests', owner, { ...payload, playerId: randomUUID() }).expect(404);
    const { id } = (await post('/privacy/requests', owner, payload).expect(201)).body;
    await review(id, anonymize).expect(409);
    await review(id, verify).expect(200);
    await review(id, anonymize).expect(409);
    await review(id, restrict).expect(200);
    const consent = (key: string) =>
      db.selectFrom('league.publication_consents').selectAll().where('id', '=', key).executeTakeFirstOrThrow();
    const withdrawn = await consent(local.consentId);
    expect(withdrawn).toMatchObject({ withdrawn_by: adminId, withdrawn_at: expect.any(Date) });
    const concurrent = await Promise.all([review(id, anonymize), review(id, anonymize)]);
    expect(concurrent.map((r) => r.status).sort()).toEqual([200, 409]);
    const registration = (key: string) =>
      db
        .selectFrom('league.rosters as r')
        .innerJoin('league.players as p', 'p.id', 'r.player_id')
        .select(['p.id', 'p.first_name', 'p.date_of_birth', 'p.position', 'p.user_id', 'r.jersey_number'])
        .where('r.id', '=', key)
        .executeTakeFirstOrThrow();
    const masked = await registration(local.rosterId);
    expect(masked).toMatchObject({
      first_name: 'Anonymous',
      date_of_birth: null,
      position: null,
      user_id: null,
      jersey_number: null,
    });
    expect(masked.id).not.toBe(playerId);
    const replacement = await db
      .selectFrom('league.organization_players')
      .selectAll()
      .where('player_id', '=', masked.id)
      .executeTakeFirstOrThrow();
    expect(replacement).toMatchObject({ processing_restricted_at: originalBan, anonymized_at: expect.any(Date) });
    expect(await consent(local.consentId)).toMatchObject({
      evidence_reference: '[redacted]',
      withdrawn_by: adminId,
      withdrawn_at: withdrawn.withdrawn_at,
    });
    expect(await consent(other.consentId)).toMatchObject({
      player_id: playerId,
      withdrawn_at: null,
      evidence_reference: 'Synthetic reference',
    });
    expect(await registration(other.rosterId)).toMatchObject({
      id: playerId,
      first_name: 'Test',
      user_id: strangerId,
      jersey_number: 17,
      position: 'center',
    });
    expect(refreshes).toContain('/league/organizations/' + local.organizationId);
    const own = (await get('/privacy/requests', owner).expect(200)).body.items.find(
      (item: { id: string }) => item.id === id,
    );
    expect(own).toMatchObject({ status: 'resolved', resolution, details: '[player details removed]' });
    expect(own).not.toHaveProperty('events');
    const events = await db
      .selectFrom('auth.privacy_request_events')
      .select(['action', 'admin_id'])
      .where('request_id', '=', id)
      .orderBy('id')
      .execute();
    expect(events).toEqual(['verify', 'restrict', 'anonymize'].map((action) => ({ action, admin_id: adminId })));
    await get('/admin/privacy-requests?status=resolved', admin).expect(200);
  });

  it('allows a current organization admin to relay a withdrawal and keeps the restriction on closure', async () => {
    const { id: playerId } = await db
      .insertInto('league.players')
      .values({ first_name: 'Test', last_name: 'Local' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const { organizationId, consentId } = await roster(playerId, ownerId);
    const assignment = await db
      .insertInto('league.organization_members')
      .values({ organization_id: organizationId, user_id: strangerId })
      .returning('id')
      .executeTakeFirstOrThrow();
    const payload = { kind: 'withdrawal', details: 'Withdraw publication', organizationId, playerId };
    const { id } = (await post('/privacy/requests', stranger, payload).expect(201)).body;
    await review(id, verify).expect(200);
    const close = { action: 'resolve', note: 'Publication removed', resolution: 'Publication withdrawn.' };
    await review(id, close).expect(409);
    await review(id, restrict).expect(200);
    await review(id, close).expect(200);
    const link = await db
      .selectFrom('league.organization_players')
      .select('processing_restricted_at')
      .where('player_id', '=', playerId)
      .executeTakeFirstOrThrow();
    expect(link.processing_restricted_at).toBeInstanceOf(Date);
    const grant = await db
      .selectFrom('league.publication_consents')
      .select('withdrawn_by')
      .where('id', '=', consentId)
      .executeTakeFirstOrThrow();
    expect(grant.withdrawn_by).toBe(adminId);
    await db.deleteFrom('league.organization_members').where('id', '=', assignment.id).execute();
    await post('/privacy/requests', stranger, payload).expect(404);
  });

  it('requires recent administrator confirmation even for verification', async () => {
    await db
      .updateTable('auth.admin_sessions')
      .set({ confirmed_at: new Date(0) })
      .where('admin_id', '=', adminId)
      .execute();
    const result = await review(randomUUID(), verify).expect(403);
    expect(result.body.code).toBe('REAUTH_REQUIRED');
  });
});
