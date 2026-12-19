import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { loginForLeague } from '../../test/league-login';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';

const databaseTests = process.env.AUTH_TEST_DB === '1' &&
  /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '') ? describe : describe.skip;

databaseTests('management reports on disposable PostgreSQL', () => {
  let app: INestApplication;
  let db: DatabaseService['db'];
  let owner: string;
  let session: string;
  const get = (path: string, filters: object = {}) => request(app.getHttpServer()).get('/league/' + path)
    .set('Authorization', session).query({ audience: 'internal', ...filters });

  beforeAll(async () => {
    process.env.INVITE_ONLY = 'false';
    process.env.AUTH_JWT_SECRET = randomUUID();
    const email = randomUUID() + '@example.test';
    const credentials = { email, password: randomUUID() };
    let code = '';
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AuthMailer)
      .useValue({ send: async (_email: string, _purpose: string, token: string) => { code = token; } }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    db = app.get(DatabaseService).db;
    const server = app.getHttpServer();
    await request(server).post('/auth/register').send(credentials).expect(200);
    await request(server).post('/auth/verify-email').send({ token: code }).expect(200);
    session = 'Bearer ' + (await loginForLeague(server, credentials)).body.accessToken;
    owner = (await request(server).get('/auth/me').set('Authorization', session).expect(200)).body.user.id;
  });
  afterAll(async () => { await app?.close(); });

  async function fixture() {
    const { id: org } = await db.insertInto('league.organizations').values({ name: 'Reports', owner_user_id: owner })
      .returning('id').executeTakeFirstOrThrow();
    const slug = 'cup-' + randomUUID();
    const { id: league } = await db.insertInto('league.leagues').values({
      organization_id: org, name: 'Basketball', time_zone: 'Asia/Manila', published_at: new Date(), slug,
    }).returning('id').executeTakeFirstOrThrow();
    const { id: season } = await db.insertInto('league.seasons').values({
      name: 'Cup', slug: 'cup', league_id: league, status: 'active',
    }).returning('id').executeTakeFirstOrThrow();
    const [{ id: division }, { id: junior }] = await db.insertInto('league.divisions')
      .values(['Open', 'Junior'].map(name => ({ name, season_id: season }))).returning('id').execute();
    const teams = await db.insertInto('league.teams').values(['Alpha', 'Bravo', 'Charlie'].map(name => ({ name, league_id: league })))
      .returning('id').execute();
    const [{ id: home }, { id: away }] = await db.insertInto('league.season_teams').values(teams.map(({ id }, i) => ({
      team_id: id, league_id: league, season_id: season, division_id: i === 2 ? junior : division,
    }))).returning('id').execute();
    const { id: schedule_id } = await db.insertInto('league.division_schedules').values({
      division_id: division, format: 'single', playoffs: true, third_place: false, team_ids: [home, away],
    }).returning('id').executeTakeFirstOrThrow();
    const game = { schedule_id, season_id: season, division_id: division, home_season_team_id: home, away_season_team_id: away };
    const base = 'seasons/' + season + '/reports/';
    return { org, league, season, division, junior, home, away, game, base, slug };
  }

  const sheet = (id: string, audience = 'internal') => get('games/' + id + '/reports/scoresheet', { audience, format: 'print' });

  it('keeps reports private, checks current membership and logs successful exports only', async () => {
    const { base, game, org, league, season } = await fixture();
    const { id } = await db.insertInto('league.games').values(game).returning('id').executeTakeFirstOrThrow();
    const path = base + 'schedule';
    await request(app.getHttpServer()).get('/league/' + path + '?audience=internal').expect(401);
    await request(app.getHttpServer()).get('/league/' + path).set('Authorization', session).expect(400);
    await get(path).expect(200).expect('Cache-Control', /private, no-store/);
    await get('games/' + id + '/reports/scoresheet').expect(200);
    const other = randomUUID();
    await db.insertInto('auth.users').values({ id: other, email: other + '@example.test', password_hash: 'unused' }).execute();
    await db.updateTable('league.organizations').set({ owner_user_id: other }).where('id', '=', org).execute();
    await db.insertInto('league.league_members').values({ league_id: league, user_id: owner, role: 'statistician' }).execute();
    await get(path, { format: 'xlsx' }).expect(404);
    await sheet(id).expect(404);
    await db.insertInto('league.organization_members').values({ organization_id: org, user_id: owner }).execute();
    await get(path, { format: 'csv' }).expect(200);
    await sheet(id).expect(200);
    await db.deleteFrom('league.organization_members').where('organization_id', '=', org).execute();
    await get(base + 'standings').expect(404);
    const logs = await db.selectFrom('league.organization_activity_logs').select(['record_id', 'actor_id', 'action'])
      .where('organization_id', '=', org).orderBy('created_at').execute();
    expect(logs).toEqual([season, id].map(record_id => ({ record_id, actor_id: owner, action: 'report.exported' })));
  });

  it('requires a visible season for sharing and scopes each filter', async () => {
    const { base, league, season, org, junior, home } = await fixture();
    const share = () => get(base + 'standings', { audience: 'shareable' });
    await share().expect(200);
    await get(base + 'schedule', { divisionId: randomUUID() }).expect(404);
    await get(base + 'player-stats', { teamId: home, divisionId: junior }).expect(404);
    await db.updateTable('league.seasons').set({ status: 'draft' }).where('id', '=', season).execute();
    await share().expect(403);
    await get(base + 'schedule').expect(200);
    await db.updateTable('league.seasons').set({ status: 'active' }).where('id', '=', season).execute();
    await db.updateTable('league.leagues').set({ published_at: null }).where('id', '=', league).execute();
    await share().expect(403);
    await db.updateTable('league.organizations').set({ suspended_at: new Date() }).where('id', '=', org).execute();
    await get(base + 'schedule').expect(403);
  });

  it('uses half-open dates, includes live games, resolves waiting seeds and returns the whole schedule', async () => {
    const { base, game, season, division } = await fixture();
    const from = '2026-03-01T00:00:00Z', to = '2026-03-02T00:00:00Z';
    const [{ id }] = await db.insertInto('league.games').values([
      { ...game, status: 'live', scheduled_at: from },
      { ...game, scheduled_at: to },
      { season_id: season, division_id: division, home_seed: 1, away_seed: 4, stage: 'semifinal', schedule_id: game.schedule_id },
      ...Array.from({ length: 21 }, () => game),
    ]).returning('id').execute();
    const path = base + 'schedule';
    await get(path, { from: to, to: from }).expect(400);
    const result = (await get(path, { from, to, status: 'scheduled' }).expect(200)).body;
    expect(result).toMatchObject({ audience: 'internal', league: 'Basketball', season: 'Cup', timeZone: 'Asia/Manila',
      rows: [{ home: 'Alpha', away: 'Bravo', status: 'live', homeScore: 0, awayScore: 0, scheduledAt: '2026-03-01T00:00:00.000Z' }] });
    const all = (await get(path).expect(200)).body.rows;
    expect(all).toHaveLength(24);
    expect(all).toContainEqual(expect.objectContaining({ home: '1st seed', away: '4th seed', stage: 'Semifinal' }));
    await sheet(id).expect(409);
  });

  it('ranks divisions independently, excludes playoffs and preserves team-only records', async () => {
    const { base, game, away, division } = await fixture();
    const [{ id: manual }, { id: forfeit }] = await db.insertInto('league.games').values([
      { ...game, status: 'completed', home_score: 32, away_score: 20 },
      { ...game, status: 'completed', home_score: 20, away_score: 0, forfeited_by_season_team_id: away },
      { ...game, stage: 'final', status: 'completed', home_score: 54, away_score: 55 },
    ]).returning('id').execute();
    const rows = (await get(base + 'standings').expect(200)).body.rows;
    expect(rows).toMatchObject([
      { division: 'Junior', rank: 1, team: 'Charlie', games: 0, winPct: 0 },
      { division: 'Open', rank: 1, team: 'Alpha', games: 2, wins: 2, losses: 0, winPct: 100, pointsFor: 52, pointsAgainst: 20, pointDifference: 32 },
      { division: 'Open', rank: 2, team: 'Bravo', wins: 0, losses: 2 },
    ]);
    expect((await get(base + 'standings', { divisionId: division }).expect(200)).body.rows).toHaveLength(2);
    expect((await get(base + 'schedule', { status: 'completed' }).expect(200)).body.rows)
      .toContainEqual(expect.objectContaining({ forfeit: 'away', homeScore: 20, awayScore: 0 }));
    for (const id of [manual, forfeit]) {
      expect((await sheet(id).expect(200)).body).toMatchObject({
        type: 'final', liveScored: false, periodScores: [], bestPlayer: null, forfeit: id === manual ? null : 'away',
        home: { score: id === manual ? 32 : 20, players: [] }, away: { score: id === manual ? 20 : 0, players: [] },
      });
    }
  });

  async function playerFixture() {
    const f = await fixture();
    const players = await db.insertInto('league.players').values(['River', 'Sky', 'Lou', 'Ren']
      .map(first_name => ({ first_name, last_name: 'Player', date_of_birth: '2015-03-01' }))).returning('id').execute();
    await db.insertInto('league.organization_players').values(players.map(({ id }) => ({
      organization_id: f.org, player_id: id,
    }))).execute();
    const rosters = await db.insertInto('league.rosters').values(players.map(({ id }, i) => ({
      season_id: f.season, season_team_id: f.home, player_id: id, jersey_number: i + 4,
    }))).returning('id').execute();
    const [{ id: pregame }, { id: final }, { id: earlier }] = await db.insertInto('league.games').values([
      f.game, { ...f.game, status: 'completed', home_score: 3, away_score: 0 },
      { ...f.game, status: 'completed', home_score: 2, away_score: 0 },
    ]).returning('id').execute();
    await db.insertInto('league.game_live_states').values([final, earlier].map(game_id => ({
      game_id, period: 3, period_count: 2, period_minutes: 12, overtime_minutes: 3,
      clock_remaining_ms: 0, bonus_fouls: 4, finished_at: new Date(),
    }))).execute();
    await db.insertInto('league.game_events').values([final, earlier].map((game_id, i) => ({
      game_id, id: randomUUID(), sequence: 1, period: 3, kind: 'points', points: 3 - i,
      season_team_id: f.home, roster_id: rosters[0].id,
    }))).execute();
    await db.insertInto('league.game_participation').values([
      { game_id: final, roster_id: rosters[1].id, status: 'played' },
      { game_id: final, roster_id: rosters[2].id, status: 'dnp' },
    ]).execute();
    await db.insertInto('league.player_game_stats').values([
      { game_id: final, roster_id: rosters[0].id, points: 3, best_player: true },
      { game_id: earlier, roster_id: rosters[0].id, points: 2, best_player: true },
      { game_id: final, roster_id: rosters[1].id, points: 0 },
    ]).execute();
    const consent = { organization_id: f.org, league_id: f.league, season_id: f.season, player_id: players[0].id,
      recorded_by: owner, approved_fields: ['name', 'stats'], authority: 'guardian', consent_date: '2025-01-01',
      evidence_reference: 'test-reference', expires_at: new Date(Date.now() + 3600_000) };
    return { ...f, consent, final, earlier, pregame, stats: f.base + 'player-stats' };
  }

  it('counts scoreless appearances, excludes DNP and unmarked players and refreshes reopened results', async () => {
    const { stats, home, away, pregame, final, earlier, base } = await playerFixture();
    expect((await sheet(pregame).expect(200)).body.home.players).toHaveLength(4);
    const players = (await get(stats, { teamId: home }).expect(200)).body.rows;
    expect(players).toMatchObject([
      { name: 'River Player', games: 2, jersey: 4, totals: { points: 5 }, perGame: { points: 2.5 } },
      { name: 'Sky Player', games: 1, jersey: 5, totals: { points: 0 }, perGame: { points: 0 } },
    ]);
    expect((await get(stats, { teamId: away }).expect(200)).body.rows).toEqual([]);
    expect((await get(stats, { search: 'rIvEr' }).expect(200)).body.rows).toEqual([players[0]]);
    expect((await get(stats, { search: '%' }).expect(200)).body.rows).toEqual([]);
    const result = (await sheet(final).expect(200)).body;
    expect(result).toMatchObject({ type: 'final', liveScored: true, bestPlayer: 'River Player', periodCount: 2,
      periodMinutes: 12, bonusFouls: 4, overtimeMinutes: 3, home: { score: 3 } });
    expect(result.periodScores[2]).toEqual({ period: 3, home: 3, away: 0 });
    expect(result.home.players).toContainEqual(expect.objectContaining({ name: 'Sky Player', stats: expect.objectContaining({ points: 0 }) }));
    await db.updateTable('league.games').set({ status: 'live', home_score: null, away_score: null }).where('id', '=', earlier).execute();
    expect((await get(stats).expect(200)).body.rows[0]).toMatchObject({ games: 1, totals: { points: 3 } });
    expect((await get(base + 'schedule', { status: 'scheduled' }).expect(200)).body.rows)
      .toContainEqual(expect.objectContaining({ status: 'live', homeScore: 2, awayScore: 0 }));
  });

  it('applies fresh guardian, download, field and restriction checks without leaking IDs or changing totals', async () => {
    const { stats, pregame, final, consent, slug, division } = await playerFixture();
    const shared = async () => (await get(stats, { audience: 'shareable', format: 'xlsx' }).expect(200)).body.rows;
    const { id } = await db.insertInto('league.publication_consents').values(consent).returning('id').executeTakeFirstOrThrow();
    const update = () => db.updateTable('league.publication_consents').where('id', '=', id);
    const leaders = await request(app.getHttpServer()).get('/public/leagues/' + slug + '/seasons/cup/stats/players')
      .query({ division }).expect(200);
    expect(leaders.body.players).toMatchObject([{ player: { name: 'River Player', jersey: null }, games: 2, perGame: { points: 2.5 } }]);
    expect(await shared()).toEqual([]);
    await update().set({ allow_downloads: true }).execute();
    expect((await sheet(pregame, 'shareable').expect(200)).body.home.players).toEqual([]);
    const report = (await sheet(final, 'shareable').expect(200)).body;
    expect(report).toMatchObject({ home: { players: [{ name: 'River Player', jersey: null }] }, bestPlayer: 'River Player' });
    expect(JSON.stringify(report)).not.toMatch(/Sky Player|test-reference|2015-03-01|[a-f0-9]{8}-[a-f0-9]{4}-/);
    expect(await shared()).toMatchObject([{ name: 'River Player', jersey: null }]);
    await update().set({ approved_fields: ['name', 'stats', 'jersey'] }).execute();
    expect(await shared()).toMatchObject([{ name: 'River Player', jersey: 4 }]);
    await expect(update().set({ approved_fields: ['name'] }).execute()).rejects.toMatchObject({ code: '23514' });
    await update().set({ approved_fields: ['name', 'stats'], authority: 'adult' }).execute();
    expect(await shared()).toEqual([]);
    await update().set({ authority: 'guardian', recorded_at: new Date(Date.now() - 90_000), expires_at: new Date(Date.now() - 30_000) }).execute();
    expect(await shared()).toEqual([]);
    await update().set({ expires_at: consent.expires_at, withdrawn_at: new Date(), withdrawn_by: owner }).execute();
    expect(await shared()).toEqual([]);
    expect((await sheet(final, 'shareable').expect(200)).body).toMatchObject({ bestPlayer: null, home: { score: 3, players: [] } });
    await db.updateTable('league.organization_players').set({ processing_restricted_at: new Date() }).where('player_id', '=', consent.player_id).execute();
    expect((await get(stats).expect(200)).body.rows).toMatchObject([{ name: 'Sky Player' }]);
    for (const game of [pregame, final]) expect((await sheet(game).expect(200)).text).not.toContain('River Player');
  });
});
