import { loginForLeague } from '../../test/league-login';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';
import { liveSnapshot } from './live-snapshot';

const databaseTests = process.env.AUTH_TEST_DB === '1' && /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '') ? describe : describe.skip;
databaseTests('participation and audited corrections', () => {
  let app: INestApplication;
  let auth: string;
  let outsider: string;
  let statistician: string;
  let timekeeper: string;
  let admin: string;
  let season: string;
  let division: string;
  let teams: string[];
  let roster: string[][];
  let gameId: string;
  let path: string;
  let device: string;
  const post = (url: string, body: object, token = auth) => request(app.getHttpServer()).post(url).set('Authorization', token).send(body);
  const get = (url: string, token = auth) => request(app.getHttpServer()).get(url).set('Authorization', token);
  const event = (extra: object = {}) => ({ id: randomUUID(), kind: 'points', points: 2, seasonTeamId: teams[0], rosterId: roster[0][0], period: 1, clockMs: 120000, recordedAt: new Date().toISOString(), ...extra });

  beforeAll(async () => {
    // Exercise the existing pre-cutover flow on the disposable database.
    process.env.INVITE_ONLY = 'false';
    process.env.ENABLE_GAME_TIMING = 'true';
    process.env.AUTH_JWT_SECRET = 'integration-test-secret-with-at-least-32-bytes';
    const emails: { email: string; token: string }[] = [];
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AuthMailer).useValue({
      send: async (email: string, _purpose: string, token: string) => { emails.push({ email, token }); }, notice: async () => {},
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    const account = async () => {
      const email = `${randomUUID()}@example.test`, password = 'correct-horse-battery-123';
      await request(app.getHttpServer()).post('/auth/register').send({ email, password }).expect(200);
      await request(app.getHttpServer()).post('/auth/verify-email').send({ token: emails.find((e) => e.email === email)!.token }).expect(200);
      return `Bearer ${(await loginForLeague(app.getHttpServer(), { email, password })).body.accessToken}`;
    };
    auth = await account(); outsider = await account();
    const org = (await post('/league/organizations', { name: 'Statistics tests' }).expect(201)).body.id;
    const league = (await post(`/league/organizations/${org}/leagues`, { name: 'Test league' }).expect(201)).body.id;
    const db = app.get(DatabaseService).db;
    async function official(role: 'timekeeper' | 'statistician' | 'admin') {
      const session = await account();
      const user = (await get('/auth/me', session).expect(200)).body.user.id;
      if (role === 'admin') await db.insertInto('league.organization_members').values({ organization_id: org, user_id: user }).execute();
      else await db.insertInto('league.league_members').values({ league_id: league, user_id: user, role }).execute();
      return session;
    }
    statistician = await official('statistician');
    timekeeper = await official('timekeeper');
    admin = await official('admin');
    season = (await post(`/league/leagues/${league}/seasons`, { name: 'Test season', startDate: '2026-01-01' }).expect(201)).body.id;
    division = (await get(`/league/seasons/${season}/divisions`).expect(200)).body[0].id;
    for (const name of ['Home', 'Away']) await post(`/league/leagues/${league}/teams`, { name, seasonId: season, divisionId: division }).expect(201);
    teams = (await get(`/league/seasons/${season}/teams?divisionId=${division}`).expect(200)).body.map((t: { id: string }) => t.id);
    roster = [[], []];
    for (let side = 0; side < 2; side++) for (let i = 0; i < 3; i++) {
      const player = (await post(`/league/organizations/${org}/players`, { firstName: `Player ${side}`, lastName: `${i}`, dateOfBirth: '2000-01-01' }).expect(201)).body.id;
      roster[side].push((await post(`/league/season-teams/${teams[side]}/roster`, { playerId: player, jerseyNumber: i + 1 }).expect(201)).body.id);
    }
    await post(`/league/seasons/${season}/status`, { status: 'active' }).expect(201);
  });
  beforeEach(async () => {
    const db = app.get(DatabaseService).db;
    gameId = (await db.insertInto('league.games').values({ season_id: season, division_id: division, home_season_team_id: teams[0], away_season_team_id: teams[1], stage: 'preliminary', status: 'scheduled' }).returning('id').executeTakeFirstOrThrow()).id;
    path = `/league/games/${gameId}/live`; device = randomUUID();
    await post(`${path}/start`, { deviceId: device, periodCount: 1, periodMinutes: 10, overtimeMinutes: 5, bonusFouls: 5 }).expect(201);
  });
  afterAll(async () => { await app?.close(); });

  it('allows an admin to reopen but reserves cancellation with recorded plays for the owner', async () => {
    await post(`${path}/events`, { deviceId: device, events: [event()] }).expect(201);
    await post(`${path}/finish`, { deviceId: device }).expect(201);
    await post(`${path}/reopen`, {}, statistician).expect(404);
    await post(`${path}/reopen`, {}, admin).expect(201);
    await post(`${path}/claim`, { deviceId: device }, admin).expect(201);
    await post(`${path}/cancel`, { deviceId: device, plays: 1 }, admin).expect(403);
  });

  async function timed(scorer = auth) {
    await post(`${path}/cancel`, { deviceId: device, plays: 0 }).expect(201);
    const start = { deviceId: device, periodCount: 1, periodMinutes: 10, overtimeMinutes: 5, bonusFouls: 5,
      timingMode: 'both', timeoutSeconds: 45, controlClock: scorer === auth };
    return (await post(`${path}/start`, start, scorer).expect(201)).body;
  }
  const command = (body: object, user = auth) => post(`${path}/clock/commands`, body, user);
  const clock = (action: string, revision: number, deviceId = device, epoch = 1) =>
    ({ deviceId, epoch, revision, at: Date.now(), commandId: randomUUID(), action });

  it('atomically charges and times one timeout for a scorer holding both devices', async () => {
    const start = await timed();
    await command(clock('start', 0)).expect(201);
    const charge = { ...clock('chargeTimeout', 1), scorerClaimId: start.scorer.claimId, period: 1, seasonTeamId: teams[0] };
    await command({ ...charge, seasonTeamId: randomUUID() }).expect(400);
    await command({ ...charge, period: 2 }).expect(409);
    await command({ ...charge, revision: 0 }).expect(409);
    await command({ ...charge, scorerClaimId: randomUUID() }).expect(409);
    const [first, retry] = await Promise.all([command(charge).expect(201), command(charge).expect(201)]);
    for (const result of [first, retry]) {
      expect(result.body).toMatchObject({ home: { timeouts: 1 }, recordedPlays: 1,
        timing: { revision: 2, game: { since: null }, shot: { since: null }, timeout: { ms: 45000 } },
        linkedTimeout: { id: charge.commandId, period: 1, status: 'active', side: 'home' } });
      expect(result.body.plays[0]).toMatchObject({ id: charge.commandId, kind: 'timeout', clockMs: result.body.timing.game.ms });
    }
    expect(first.body.version).toBe(retry.body.version);
    await command({ ...charge, seasonTeamId: teams[1] }).expect(409);
    await command({ ...charge, ...clock('chargeTimeout', 2) }).expect(409);
    const plain = event({ kind: 'timeout', rosterId: undefined, points: undefined });
    const batch = await post(`${path}/events`, { deviceId: device, events: [plain, event()] }).expect(201);
    expect(batch.body.rejected).toEqual([expect.objectContaining({ id: plain.id })]);
    expect(batch.body.home).toMatchObject({ score: 2, timeouts: 1 });
    const ended = await command(clock('cancelTimeout', 2)).expect(201);
    expect(ended.body.linkedTimeout.status).toBe('completed');
    expect(ended.body.home.timeouts).toBe(1);
    const undone = await post(`${path}/events/${charge.commandId}/void`, { deviceId: device }).expect(201);
    expect(undone.body.linkedTimeout.status).toBe('cancelled');
    expect((await command(charge).expect(201)).body.home.timeouts).toBe(0);
  });

  it('requires confirmation by the current operator and links a running timer without restarting it', async () => {
    const start = await timed(statistician);
    const other = randomUUID();
    await post(`${path}/clock/claim`, { deviceId: other, epoch: 1 }, timekeeper).expect(201);
    const timer = await command(clock('timeout', 1, other, 2), timekeeper).expect(201);
    const ask = { ...clock('requestTimeout', 2, device, 2), period: 1, seasonTeamId: teams[1], scorerClaimId: start.scorer.claimId };
    await command(ask, timekeeper).expect(403);
    await command({ ...ask, action: 'chargeTimeout' }, statistician).expect(403);
    await command({ ...ask, action: 'chargeTimeout', deviceId: other }, timekeeper).expect(403);
    await command(ask, statistician).expect(201);
    const pending = await command(ask, statistician).expect(201);
    expect(pending.body).toMatchObject({ linkedTimeout: { id: ask.commandId, side: 'away', status: 'pending' },
      away: { timeouts: 0 }, plays: [], timing: { revision: 2, timeout: timer.body.timing.timeout } });
    await command({ ...ask, commandId: randomUUID() }, statistician).expect(409);
    expect(await liveSnapshot(app.get(DatabaseService).db, gameId, false)).not.toHaveProperty('linkedTimeout');
    const confirm = { ...clock('confirmTimeout', 2, other, 2), period: 1, timeoutId: ask.commandId };
    await command(confirm, statistician).expect(403);
    await command({ ...confirm, timeoutId: randomUUID() }, timekeeper).expect(409);
    await command({ ...confirm, seasonTeamId: teams[0] }, timekeeper).expect(400);
    const accepted = await command(confirm, timekeeper).expect(201);
    expect(accepted.body).not.toHaveProperty('plays');
    expect(accepted.body).not.toHaveProperty('scorer');
    expect(accepted.body.linkedTimeout).toEqual({ id: ask.commandId, side: 'away', status: 'active', period: 1 });
    expect(accepted.body.timing.timeout).toEqual(timer.body.timing.timeout);
    expect((await command(confirm, timekeeper).expect(201)).body.away.timeouts).toBe(1);
    await command({ ...confirm, ...clock('confirmTimeout', 3, other, 2) }, timekeeper).expect(409);
    const db = app.get(DatabaseService).db;
    const charge = await db.selectFrom('league.game_events').selectAll().where('id', '=', ask.commandId).executeTakeFirstOrThrow();
    expect(charge).toMatchObject({ recorded_by_user_id: start.scorer.userId, device_id: device, season_team_id: teams[1] });
    await db.updateTable('league.game_live_states').set({ timeout_since: new Date(Date.now() - 46000) }).where('game_id', '=', gameId).execute();
    expect((await get(path, statistician).expect(200)).body.linkedTimeout.status).toBe('completed');
    await command(clock('start', 3, other, 2), timekeeper).expect(201);
    expect((await db.selectFrom('league.game_timeouts').select('status').where('id', '=', ask.commandId).executeTakeFirstOrThrow()).status).toBe('completed');
  });

  it('withdraws uncharged requests and rejects stale requests across both takeovers and periods', async () => {
    const start = await timed(statistician);
    const other = randomUUID();
    const request = { ...clock('requestTimeout', 0), period: 1, seasonTeamId: teams[0], scorerClaimId: start.scorer.claimId };
    await command(request, statistician).expect(201);
    await post(`${path}/period`, { deviceId: device, revision: 0, early: true }, statistician).expect(409);
    const claimed = await post(`${path}/clock/claim`, { deviceId: other, epoch: 1 }, timekeeper).expect(201);
    expect(claimed.body.linkedTimeout.status).toBe('pending');
    const withdraw = { ...clock('withdrawTimeout', 1, device, 2), period: 1, scorerClaimId: start.scorer.claimId, timeoutId: request.commandId };
    expect((await command(withdraw, statistician).expect(201)).body.linkedTimeout.status).toBe('cancelled');
    await command(withdraw, statistician).expect(201);
    const confirm = { ...clock('confirmTimeout', 1, other, 2), period: 1, timeoutId: request.commandId };
    await command(confirm, timekeeper).expect(409);
    const ask = { ...request, ...clock('requestTimeout', 1, device, 2) };
    await command(ask, statistician).expect(201);
    await post(`${path}/claim`, { deviceId: other }).expect(201);
    await post(`${path}/claim`, { deviceId: device }, statistician).expect(201);
    await command({ ...ask, commandId: randomUUID() }, statistician).expect(409);
    await command({ ...confirm, timeoutId: ask.commandId }, timekeeper).expect(409);
    const next = (await get(path, statistician).expect(200)).body;
    const again = { ...ask, commandId: randomUUID(), scorerClaimId: next.scorer.claimId };
    await command(again, statistician).expect(201);
    await post(`${path}/clock/claim`, { deviceId: device, epoch: 2, takeover: true }).expect(201);
    await command({ ...confirm, timeoutId: again.commandId }, timekeeper).expect(409);
    const advanced = await post(`${path}/period`, { deviceId: device, revision: 2, early: true }, statistician).expect(201);
    expect(advanced.body.home.timeouts).toBe(0);
    await command({ ...again, ...clock('requestTimeout', 3, device, 4) }, statistician).expect(409);
  });

  it('carries the last regulation period and every overtime into the team foul total', async () => {
    const foul = event({ kind: 'foul', points: undefined });
    await post(`${path}/events`, { deviceId: device, events: [foul] }).expect(201);
    const first = await post(`${path}/period`, { deviceId: device }).expect(201);
    expect(first.body.home.teamFouls).toBe(1);
    await post(`${path}/events`, { deviceId: device, events: [event({ kind: 'foul', points: undefined, period: 2 })] }).expect(201);
    const second = await post(`${path}/period`, { deviceId: device }).expect(201);
    expect(second.body.home.teamFouls).toBe(2);
    const undo = await post(`${path}/events/${foul.id}/void`, { deviceId: device }).expect(201);
    expect(undo.body.home.teamFouls).toBe(1);
  });

  it('treats a repeated period end as done instead of ending the next period', async () => {
    const ended = await post(`${path}/period`, { deviceId: device, period: 1 }).expect(201);
    expect(ended.body.period).toBe(2);
    const retried = await post(`${path}/period`, { deviceId: device, period: 1 }).expect(201);
    expect(retried.body.period).toBe(2);
    await post(`${path}/period`, { deviceId: device, period: 4 }).expect(409);
    const next = await post(`${path}/period`, { deviceId: device, period: 2 }).expect(201);
    expect(next.body.period).toBe(3);
  });

  it('saves zero-stat appearances and excludes DNP, without inventing participation for unmarked players', async () => {
    await post(`${path}/participation`, { deviceId: device, rosterId: roster[0][1], status: 'played' }).expect(201);
    await post(`${path}/participation`, { deviceId: device, rosterId: roster[0][2], status: 'dnp' }).expect(201);
    const view = (await post(`${path}/events`, { deviceId: device, events: [event()] }).expect(201)).body;
    expect(view.home.players.map((p: { participation: string }) => p.participation)).toEqual(['played', 'played', 'dnp']);
    expect(view.away.players[0].participation).toBe('unmarked');
    await post(`${path}/finish`, { deviceId: device }).expect(201);
    const stats = await app.get(DatabaseService).db.selectFrom('league.player_game_stats').selectAll().where('game_id', '=', gameId).execute();
    expect(stats).toHaveLength(2);
    expect(stats.find((s) => s.roster_id === roster[0][1])).toMatchObject({ points: 0, rebounds: 0, assists: 0 });
  });

  it('keeps older consoles\' participation working, and lets a play override DNP', async () => {
    await post(`${path}/participation`, { deviceId: randomUUID(), rosterId: roster[0][0], status: 'played' }).expect(409);
    await post(`${path}/participation`, { deviceId: device, rosterId: randomUUID(), status: 'played' }).expect(400);
    await post(`${path}/participation`, { deviceId: device, rosterId: roster[0][0], status: 'dnp' }).expect(201);
    const play = event();
    const recorded = (await post(`${path}/events`, { deviceId: device, events: [play] }).expect(201)).body;
    expect(recorded.rejected).toEqual([]);
    expect(recorded.home.players[0]).toMatchObject({ points: 2, participation: 'played' });
    await post(`${path}/participation`, { deviceId: device, rosterId: roster[0][0], status: 'dnp' }).expect(400);
    await post(`${path}/events/${play.id}/void`, { deviceId: device }).expect(201);
    await post(`${path}/participation`, { deviceId: device, rosterId: roster[0][0], status: 'unmarked' }).expect(201);
    expect((await get(path).expect(200)).body.home.players[0].participation).toBe('unmarked');
  });

  it('does not count a player whose only play was undone or given to someone else', async () => {
    const mistap = event(), wrongPlayer = event({ rosterId: roster[0][1] });
    await post(`${path}/events`, { deviceId: device, events: [mistap, wrongPlayer] }).expect(201);
    const undone = (await post(`${path}/events/${mistap.id}/void`, { deviceId: device }).expect(201)).body;
    expect(undone.home.players[0].participation).toBe('unmarked');
    const moved = (await post(`${path}/events/${wrongPlayer.id}/correct`, { deviceId: device, commandId: randomUUID(), expectedRevision: 0,
      event: { ...wrongPlayer, rosterId: roster[0][2] } }).expect(201)).body;
    expect(moved.home.players.map((p: { participation: string }) => p.participation)).toEqual(['unmarked', 'unmarked', 'played']);
    await post(`${path}/finish`, { deviceId: device }).expect(201);
    const stats = await app.get(DatabaseService).db.selectFrom('league.player_game_stats').select('roster_id').where('game_id', '=', gameId).execute();
    expect(stats.map((row) => row.roster_id)).toEqual([roster[0][2]]);
  });

  it('settles who played from the finish checklist and keeps it through reopening', async () => {
    const appearances = async () => (await get(path).expect(200)).body;
    const statuses = (game: { home: { players: { participation: string }[] }; away: { players: { participation: string }[] } }) =>
      [game.home, game.away].map((side) => side.players.map((p) => p.participation));
    await post(`${path}/events`, { deviceId: device, events: [event()] }).expect(201);
    // Saved by an older console during the game; the checklist replaces it.
    await post(`${path}/participation`, { deviceId: device, rosterId: roster[1][2], status: 'played' }).expect(201);
    await post(`${path}/finish`, { deviceId: device, played: [randomUUID()] }).expect(400);
    await post(`${path}/finish`, { deviceId: device, played: ['not-an-id'] }).expect(400);
    expect((await appearances()).status).toBe('live');
    await post(`${path}/finish`, { deviceId: device, played: [roster[0][1], roster[1][0], roster[1][0]] }).expect(201);
    expect(statuses(await appearances())).toEqual([['played', 'played', 'dnp'], ['played', 'dnp', 'dnp']]);
    const db = app.get(DatabaseService).db;
    const saved = () => db.selectFrom('league.player_game_stats').select(['roster_id', 'points']).where('game_id', '=', gameId).orderBy('points', 'desc').execute();
    const first = await saved();
    expect(first).toHaveLength(3);
    expect(first[0]).toEqual({ roster_id: roster[0][0], points: 2 });
    expect(first.slice(1).map((row) => row.roster_id).sort()).toEqual([roster[0][1], roster[1][0]].sort());

    await post(`${path}/reopen`, {}).expect(201);
    await post(`${path}/claim`, { deviceId: device }).expect(201);
    // Someone left off the checklist can still be recorded, and an empty checklist clears the earlier ticks.
    await post(`${path}/events`, { deviceId: device, events: [event({ kind: 'rebound', points: undefined, rosterId: roster[0][2] })] }).expect(201);
    expect(statuses(await appearances())).toEqual([['played', 'played', 'played'], ['played', 'dnp', 'dnp']]);
    await post(`${path}/finish`, { deviceId: device, played: [] }).expect(201);
    expect((await saved()).map((row) => row.roster_id).sort()).toEqual([roster[0][0], roster[0][2]].sort());
  });

  it('atomically reattributes a basket, preserves its original entry and retries without duplicate corrections', async () => {
    const play = event(); await post(`${path}/events`, { deviceId: device, events: [play] }).expect(201);
    const correction = { deviceId: device, commandId: randomUUID(), expectedRevision: 0, event: { ...play, points: 3, seasonTeamId: teams[1], rosterId: roster[1][1], clockMs: 119900 }, reason: 'Wrong player and shot value' };
    const result = (await post(`${path}/events/${play.id}/correct`, correction).expect(201)).body;
    expect(result.home.score).toBe(0); expect(result.away.score).toBe(3);
    expect(result.away.players[1]).toMatchObject({ points: 3, participation: 'played' });
    expect(result.periodScores[0]).toMatchObject({ home: 0, away: 3 });
    await post(`${path}/events/${play.id}/correct`, correction).expect(201);
    await post(`${path}/events/${play.id}/correct`, { ...correction, commandId: randomUUID() }).expect(409);
    await post(`${path}/events/${play.id}/correct`, { ...correction, reason: 'Different payload' }).expect(409);
    const activity = await app.get(DatabaseService).db.selectFrom('league.organization_activity_logs')
      .select('action').where('record_id', '=', gameId).where('action', '=', 'play.corrected').execute();
    expect(activity).toHaveLength(1);
    const history = (await get(`${path}/events`).expect(200)).body;
    const corrected = history.find((e: { id: string }) => e.id === play.id);
    expect(corrected.revision).toBe(1); expect(corrected.corrections).toHaveLength(1);
    expect(corrected.corrections[0]).toMatchObject({ before: { points: 2, rosterId: roster[0][0] }, after: { points: 3, rosterId: roster[1][1] }, reason: correction.reason });
    expect(corrected.corrections[0].at).toBeTruthy(); expect(corrected.corrections[0].by).toBeTruthy();
    const undone = (await post(`${path}/events/${play.id}/void`, { deviceId: device }).expect(201)).body;
    expect(undone.away.score).toBe(0);
    await post(`${path}/events/${play.id}/correct`, { ...correction, commandId: randomUUID(), expectedRevision: 1 }).expect(409);
  });

  it('rejects invalid corrections and prevents writes by another scorer or after finishing', async () => {
    const play = event(); await post(`${path}/events`, { deviceId: device, events: [play] }).expect(201);
    const body = { deviceId: device, commandId: randomUUID(), expectedRevision: 0, event: play };
    await post(`${path}/events/${play.id}/correct`, body, outsider).expect(404);
    await get(`${path}/events`, outsider).expect(404);
    await post(`${path}/events/${play.id}/correct`, { ...body, deviceId: randomUUID() }).expect(409);
    for (const invalid of [{ rosterId: roster[1][0] }, { period: 2 }, { clockMs: 600001 }, { kind: 'assist' }, { points: 4 }]) {
      await post(`${path}/events/${play.id}/correct`, { ...body, event: { ...play, ...invalid } }).expect(400);
    }
    await post(`${path}/finish`, { deviceId: device }).expect(201);
    await post(`${path}/events/${play.id}/correct`, body).expect(400);
    await post(`${path}/participation`, { deviceId: device, rosterId: roster[0][1], status: 'played' }).expect(400);
  });
  it('corrects fouls and older plays, moves period totals, and keeps the final appearance through reopening', async () => {
    const foulEvents = Array.from({ length: 5 }, () => event({ kind: 'foul', points: undefined }));
    await post(`${path}/events`, { deviceId: device, events: foulEvents }).expect(201);
    const corrected = (await post(`${path}/events/${foulEvents[0].id}/correct`, { deviceId: device, commandId: randomUUID(), expectedRevision: 0, event: { ...foulEvents[0], kind: 'assist' } }).expect(201)).body;
    expect(corrected.home.players[0]).toMatchObject({ fouls: 4, assists: 1 });
    const basket = event();
    await post(`${path}/events`, { deviceId: device, events: [basket, ...Array.from({ length: 31 }, () => event({ kind: 'rebound', points: undefined, rosterId: roster[0][1] }))] }).expect(201);
    // Simulate a later period to exercise historical correction without changing the clock.
    await app.get(DatabaseService).db.updateTable('league.game_live_states').set({ period: 2 }).where('game_id', '=', gameId).execute();
    const moved = (await post(`${path}/events/${basket.id}/correct`, { deviceId: device, commandId: randomUUID(), expectedRevision: 0, event: { ...basket, period: 2, clockMs: 299900 } }).expect(201)).body;
    expect(moved.periodScores).toEqual([{ period: 1, home: 0, away: 0 }, { period: 2, home: 2, away: 0 }]);
    const history = (await get(`${path}/events`).expect(200)).body;
    expect(history).toHaveLength(37);
    expect(history.find((play: { id: string }) => play.id === basket.id)).toMatchObject({ period: 2, revision: 1 });
    await post(`${path}/participation`, { deviceId: device, rosterId: roster[0][2], status: 'played' }).expect(201);
    await post(`${path}/finish`, { deviceId: device }).expect(201);
    await post(`${path}/reopen`, {}).expect(201);
    await post(`${path}/reopen`, {}).expect(400);
    const activity = await app.get(DatabaseService).db.selectFrom('league.organization_activity_logs')
      .select('action').where('record_id', '=', gameId).where('action', '=', 'game.reopened').execute();
    expect(activity).toHaveLength(1);
    const reopened = (await get(path).expect(200)).body;
    expect(reopened.home.players[2]).toMatchObject({ participation: 'played', points: 0 });
    await post(`${path}/claim`, { deviceId: device }).expect(201);
    await post(`${path}/finish`, { deviceId: device }).expect(201);
    const stats = await app.get(DatabaseService).db.selectFrom('league.player_game_stats').selectAll().where('game_id', '=', gameId).execute();
    expect(stats).toHaveLength(3);
  });

});
