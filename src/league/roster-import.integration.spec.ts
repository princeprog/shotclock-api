import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { loginForLeague } from '../../test/league-login';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';
import { WebsiteRevalidationService } from '../public/website-revalidation.service';
import { LeagueService } from './league.service';
import { RosterImportService } from './roster-import.service';
import type { ImportBody, ImportRow } from './roster-import.dto';

const databaseTests =
  process.env.AUTH_TEST_DB === '1' && /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '')
    ? describe
    : describe.skip;

databaseTests('roster imports on isolated PostgreSQL', () => {
  let app: NestExpressApplication;
  let db: DatabaseService['db'];
  let league: LeagueService;
  let imports: RosterImportService;
  let owner: string;
  let header: string;
  let org: string;
  let leagueId: string;
  let season: string;
  let path: string;
  const row: ImportRow = {
    row: 4,
    team: ' Test   team',
    division: 'OPEN',
    firstName: 'Alex',
    lastName: 'Example',
    dateOfBirth: '2007-04-12',
    position: 'SF',
    jerseyNumber: '19',
  };

  beforeAll(async () => {
    process.env.INVITE_ONLY = 'false';
    process.env.AUTH_JWT_SECRET = randomUUID();
    let verification: string;
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthMailer)
      .useValue({
        send: async (_email: string, _purpose: string, value: string) => {
          verification = value;
        },
      })
      .overrideProvider(WebsiteRevalidationService)
      .useValue({ enabled: false })
      .compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.useBodyParser('json', { limit: '2mb' });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    const server = app.getHttpServer();
    const credentials = { email: randomUUID() + '@example.test', password: randomUUID() };
    await request(server).post('/auth/register').send(credentials).expect(200);
    await request(server).post('/auth/verify-email').send({ token: verification! }).expect(200);
    const login = await loginForLeague(server, credentials);
    header = 'Bearer ' + login.body.accessToken;
    owner = login.body.user.id;
    db = app.get(DatabaseService).db;
    league = app.get(LeagueService);
    imports = app.get(RosterImportService);
    org = (await league.createOrganization(owner, { name: 'Import tests' })).id;
    leagueId = (await league.createLeague(owner, org, { name: 'Basketball' })).id;
    season = (await league.createSeason(owner, leagueId, { name: 'Spring', startDate: '2025-04-12' })).id;
    const division = await db
      .selectFrom('league.divisions')
      .select('id')
      .where('season_id', '=', season)
      .executeTakeFirstOrThrow();
    await league.createTeam(owner, leagueId, {
      name: 'Test Team',
      seasonId: season,
      divisionId: division.id,
    });
    path = '/league/seasons/' + season + '/roster-imports';
  }, 15000);

  afterAll(async () => {
    await app?.close();
  });
  async function pending(body: ImportBody, user = owner) {
    const { revision } = await imports.preview(user, season, body);
    return { ...body, requestId: randomUUID(), revision };
  }
  async function person(name: string) {
    return league.createPlayer(owner, org, {
      firstName: name,
      lastName: row.lastName,
      dateOfBirth: row.dateOfBirth,
      position: 'center',
    });
  }

  it('validates the session and payload and replays concurrent requests with one audited result', async () => {
    const server = app.getHttpServer();
    const preview = path + '/preview';
    const body = { rows: [row] };
    await request(server).post(preview).send(body).expect(401);
    await request(server).post(preview).set('Authorization', header).send({ rows: [] }).expect(400);
    const reviewed = await request(server).post(preview).set('Authorization', header).send(body).expect(201);
    expect(reviewed.headers['cache-control']).toContain('no-store');
    expect(reviewed.body.rows[0].action).toBe('create');
    expect(reviewed.body.entries).toBeUndefined();
    const commit = { ...body, requestId: randomUUID(), revision: reviewed.body.revision };
    const send = () => request(server).post(path).set('Authorization', header).send(commit).expect(201);
    const [first, second] = await Promise.all([send(), send()]);
    expect(first.body).toEqual({ created: 1, reused: 0, skipped: 0 });
    expect(second.body).toEqual(first.body);
    const logs = await db
      .selectFrom('league.organization_activity_logs')
      .select('id')
      .where('organization_id', '=', org)
      .where('action', '=', 'roster.imported')
      .where('record_id', '=', commit.requestId)
      .execute();
    expect(logs).toHaveLength(1);
    await request(server)
      .post(path)
      .set('Authorization', header)
      .send({ ...commit, rows: [{ ...row, position: 'PG' }] })
      .expect(409);
    const skip = await pending(body);
    await expect(imports.commit(owner, season, skip)).resolves.toEqual({ created: 0, reused: 0, skipped: 1 });
  });

  it('requires renewed review for a changed choice and reuses only the confirmed profile without editing it', async () => {
    const saved = await person('Match');
    const match = { ...row, firstName: 'match', jerseyNumber: '12' };
    const draft = await pending({ rows: [match] });
    await expect(imports.commit(owner, season, draft)).rejects.toMatchObject({ status: 409 });
    const rows = [{ ...match, playerId: saved.id }];
    await expect(imports.commit(owner, season, { ...draft, rows })).rejects.toMatchObject({ status: 409 });
    const ready = await pending({ rows });
    await expect(imports.commit(owner, season, ready)).resolves.toEqual({
      created: 0,
      reused: 1,
      skipped: 0,
    });
    const unchanged = await db
      .selectFrom('league.players')
      .select(['first_name', 'position'])
      .where('id', '=', saved.id)
      .executeTakeFirst();
    expect(unchanged).toEqual({ first_name: 'Match', position: 'center' });
  });

  it('isolates organizations and rechecks membership and restrictions at confirmation', async () => {
    const actor = randomUUID();
    await db
      .insertInto('auth.users')
      .values({ id: actor, email: actor + '@example.test', password_hash: 'unused' })
      .execute();
    const other = await league.createOrganization(actor, { name: 'Other' });
    const profile = { firstName: 'Private', lastName: row.lastName, dateOfBirth: row.dateOfBirth };
    const elsewhere = await league.createPlayer(actor, other.id, profile);
    const body = { rows: [{ ...row, ...profile, jerseyNumber: '' }] };
    await expect(imports.preview(actor, season, body)).rejects.toMatchObject({ status: 404 });
    await db
      .insertInto('league.organization_members')
      .values({ user_id: actor, organization_id: org, role: 'admin' })
      .execute();
    const review = await imports.preview(actor, season, body);
    expect(review.rows[0]).toMatchObject({ matches: [], action: 'create' });
    const forged = await imports.preview(actor, season, {
      rows: [{ ...body.rows[0], playerId: elsewhere.id }],
    });
    expect(forged.rows[0].action).toBe('error');
    const managed = await pending({ rows: [{ ...body.rows[0], firstName: 'Staff managed' }] }, actor);
    await expect(imports.commit(actor, season, managed)).resolves.toEqual({
      created: 1,
      reused: 0,
      skipped: 0,
    });
    await expect(imports.commit(owner, season, managed)).rejects.toMatchObject({ status: 409 });
    const draft = await pending(body, actor);
    await db
      .deleteFrom('league.organization_members')
      .where('user_id', '=', actor)
      .where('organization_id', '=', org)
      .execute();
    await expect(imports.commit(actor, season, draft)).rejects.toMatchObject({ status: 404 });
    await expect(imports.commit(actor, season, managed)).rejects.toMatchObject({ status: 404 });
    const local = await person(profile.firstName);
    const consented = await pending({ rows: [{ ...body.rows[0], playerId: local.id }] });
    await db
      .updateTable('league.organization_players')
      .set({ processing_restricted_at: new Date() })
      .where('player_id', '=', local.id)
      .execute();
    await expect(imports.commit(owner, season, consented)).rejects.toMatchObject({ status: 409 });
    expect((await imports.preview(owner, season, body)).rows[0]).toMatchObject({
      matches: [],
      action: 'error',
    });
  });

  it('recognizes name variants across accents and whitespace in a team-scoped review', async () => {
    const original = await person('María   Luisa');
    const single = { ...row, team: '', division: '', firstName: 'MARI\u0301A Luisa', jerseyNumber: '' };
    const teams = (await imports.preview(owner, season, { rows: [row] })).teams;
    const review = await imports.preview(owner, season, { seasonTeamId: teams[0].id, rows: [single] });
    expect(review.rows[0]).toMatchObject({ action: 'review', matches: [{ id: original.id }] });
  });

  it('rolls back all inserts on a late audit failure, allowing the exact request to retry', async () => {
    const firstName = randomUUID();
    const ready = await pending({ rows: [{ ...row, firstName, jerseyNumber: '41' }] });
    // Inject a failure only in this transaction, after persisting the receipt.
    const failingDb = db.withPlugin({
      transformQuery({ node }) {
        if (
          node.kind === 'InsertQueryNode' &&
          node.into?.table.identifier.name === 'organization_activity_logs'
        )
          throw new Error('Audit unavailable');
        return node;
      },
      async transformResult({ result }) {
        return result;
      },
    });
    const failing = new RosterImportService(
      Object.create(app.get(DatabaseService), { db: { value: failingDb } }),
    );
    await expect(failing.commit(owner, season, ready)).rejects.toThrow('Audit unavailable');
    expect(
      await db.selectFrom('league.players').select('id').where('first_name', '=', firstName).execute(),
    ).toHaveLength(0);
    expect(
      await db.selectFrom('league.roster_imports').select('id').where('id', '=', ready.requestId).execute(),
    ).toHaveLength(0);
    await expect(imports.commit(owner, season, ready)).resolves.toEqual({
      created: 1,
      reused: 0,
      skipped: 0,
    });
  });

  it('rejects stale reviews after overlapping commits without partial people, receipts or jerseys', async () => {
    const first = await pending({ rows: [{ ...row, firstName: 'First', jerseyNumber: '30' }] });
    const next = await pending({
      rows: [
        { ...row, firstName: 'Second', jerseyNumber: '30' },
        { ...row, firstName: 'Third', row: 8, jerseyNumber: '31' },
      ],
    });
    const results = await Promise.allSettled([first, next].map((d) => imports.commit(owner, season, d)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const loser = results[0].status === 'rejected' ? first : next;
    await expect(imports.commit(owner, season, loser)).rejects.toMatchObject({ status: 409 });
    expect(
      await db.selectFrom('league.roster_imports').select('id').where('id', '=', loser.requestId).execute(),
    ).toHaveLength(0);
    expect(
      await db
        .selectFrom('league.players as p')
        .innerJoin('league.organization_players as op', 'op.player_id', 'p.id')
        .select('p.id')
        .where('op.organization_id', '=', org)
        .where(
          'p.first_name',
          'in',
          loser.rows.map((r) => r.firstName),
        )
        .execute(),
    ).toHaveLength(0);
  });

  it('commits a thousand rows in an active season, and blocks archived or completed seasons', async () => {
    const status = async (status: string, archived_at: Date | null = null) =>
      db.updateTable('league.seasons').set({ status, archived_at }).where('id', '=', season).execute();
    await status('active');
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      ...row,
      firstName: 'Synthetic ' + index,
      row: index + 1,
      jerseyNumber: '',
    }));
    const server = app.getHttpServer();
    const { body: review } = await request(server)
      .post(path + '/preview')
      .set('Authorization', header)
      .send({ rows })
      .expect(201);
    expect(review.rows).toHaveLength(1000);
    const ready = { rows, requestId: randomUUID(), revision: review.revision };
    const response = await request(server).post(path).set('Authorization', header).send(ready).expect(201);
    expect(response.body).toEqual({
      created: 1000,
      reused: 0,
      skipped: 0,
    });
    await status('completed');
    await expect(imports.preview(owner, season, { rows: [row] })).rejects.toMatchObject({ status: 400 });
    await status('draft', new Date());
    await expect(imports.preview(owner, season, { rows: [row] })).rejects.toMatchObject({ status: 409 });
  }, 15000);
});
