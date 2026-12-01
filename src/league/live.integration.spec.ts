import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';
import { liveSnapshot } from './live-snapshot';

const databaseTests = process.env.AUTH_TEST_DB === '1' && /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '') ? describe : describe.skip;

databaseTests('live scoring against isolated PostgreSQL', () => {
  let app: INestApplication;
  const emails: { email: string; token: string }[] = [];
  const invitations: { email: string; token: string }[] = [];
  beforeAll(async () => {
    process.env.AUTH_JWT_SECRET = 'integration-test-secret-with-at-least-32-bytes';
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AuthMailer).useValue({
      send: async (email: string, _purpose: string, token: string) => { emails.push({ email, token }); },
      notice: async () => {},
      sendInvitation: async (email: string, _league: string, _inviter: string, token: string) => { invitations.push({ email, token }); },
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
    return { email, auth: `Bearer ${(await request(app.getHttpServer()).post('/auth/login').send({ email, password }).expect(200)).body.accessToken}` };
  }

  it('scores a game play by play, hands it between devices, and finishes it into the result and player stats', async () => {
    const owner = await account();
    const post = (url: string, body: object, auth = owner.auth) => request(app.getHttpServer()).post(`/league${url}`).set('Authorization', auth).send(body);
    const get = (url: string, auth = owner.auth) => request(app.getHttpServer()).get(`/league${url}`).set('Authorization', auth);
    const db = app.get(DatabaseService).db;
    const org = (await post('/organizations', { name: 'Live org' }).expect(201)).body;
    const league = (await post(`/organizations/${org.id}/leagues`, { name: 'Live league' }).expect(201)).body;
    const season = (await post(`/leagues/${league.id}/seasons`, { name: 'Live season', startDate: '2026-01-01' }).expect(201)).body;
    const open = (await get(`/seasons/${season.id}/divisions`).expect(200)).body[0];
    for (const name of ['Hawks', 'Owls']) await post(`/leagues/${league.id}/teams`, { name, seasonId: season.id, divisionId: open.id }).expect(201);
    const [hawks, owls] = (await get(`/seasons/${season.id}/teams?divisionId=${open.id}`).expect(200)).body as { id: string }[];
    const roster: Record<string, string[]> = { [hawks.id]: [], [owls.id]: [] };
    for (const team of [hawks, owls]) for (let index = 0; index < 2; index += 1) {
      const player = (await post(`/organizations/${org.id}/players`, { firstName: 'Player', lastName: `${index}`, dateOfBirth: '2000-01-01' }).expect(201)).body;
      roster[team.id].push((await post(`/season-teams/${team.id}/roster`, { playerId: player.id, jerseyNumber: index + 4 }).expect(201)).body.id);
    }
    const game = await db.insertInto('league.games').values({ season_id: season.id, division_id: open.id, home_season_team_id: hawks.id, away_season_team_id: owls.id, stage: 'preliminary', status: 'scheduled', scheduled_at: new Date() }).returning('id').executeTakeFirstOrThrow();
    const live = `/games/${game.id}/live`;
    const format = { periodCount: 2, periodMinutes: 10, overtimeMinutes: 5, bonusFouls: 2 };
    const deviceA = randomUUID();
    const deviceB = randomUUID();
    await post(`${live}/start`, { deviceId: deviceA, ...format }).expect(400);
    await post(`/seasons/${season.id}/status`, { status: 'active' }).expect(201);

    const keeperEmail = `keeper-${randomUUID()}@example.test`;
    await post(`/leagues/${league.id}/invitations`, { email: keeperEmail }).expect(201);
    const keeper = await account(keeperEmail);
    const outsider = await account();
    await get(live, outsider.auth).expect(404);
    await post(`${live}/start`, { deviceId: deviceA, ...format }, keeper.auth).expect(404);
    await post('/invitations/accept', { token: invitations.find((item) => item.email === keeperEmail)!.token }, keeper.auth).expect(201);

    expect((await get(live, keeper.auth).expect(200)).body).toMatchObject({ status: 'scheduled', live: false, format: { periodCount: 4, periodMinutes: 10 } });
    const started = (await post(`${live}/start`, { deviceId: deviceA, ...format }, keeper.auth).expect(201)).body;
    expect(started).toMatchObject({ status: 'live', period: 1, clock: { remainingMs: 600000, running: false }, home: { score: 0, players: [expect.objectContaining({ jersey: 4 }), expect.objectContaining({ jersey: 5 })] } });
    await post(`${live}/start`, { deviceId: deviceB, ...format }, keeper.auth).expect(409);
    await post(`/games/${game.id}/score`, { homeScore: 1, awayScore: 0 }).expect(400);
    await request(app.getHttpServer()).patch(`/league/games/${game.id}`).set('Authorization', owner.auth).send({ scheduledAt: new Date().toISOString() }).expect(400);

    const play = (kind: string, team: string, player: string | undefined, extra: object = {}) => ({ id: randomUUID(), kind, seasonTeamId: team, rosterId: player, period: 1, clockMs: 500000, recordedAt: new Date().toISOString(), ...extra });
    const three = play('points', hawks.id, roster[hawks.id][0], { points: 3 });
    const batch = [three, play('assist', hawks.id, roster[hawks.id][1]), play('points', owls.id, roster[owls.id][0], { points: 2 }), play('foul', owls.id, roster[owls.id][1]), play('foul', owls.id, roster[owls.id][0]), play('timeout', hawks.id, undefined)];
    await post(`${live}/events`, { deviceId: deviceA, events: batch }, keeper.auth).expect(201);
    const repeated = (await post(`${live}/events`, { deviceId: deviceA, events: batch }, keeper.auth).expect(201)).body;
    expect(repeated).toMatchObject({ home: { score: 3, timeouts: 1, inBonus: true }, away: { score: 2, teamFouls: 2 } });
    expect(repeated.plays).toHaveLength(6);
    const listed = (await get(`/seasons/${season.id}/games?scope=season&status=scheduled`).expect(200)).body.items;
    expect(listed).toEqual([expect.objectContaining({ id: game.id, status: 'live', live_scored: true, live_home_score: 3, live_away_score: 2 })]);
    expect((await get(`/seasons/${season.id}/dashboard`).expect(200)).body.live).toEqual([expect.objectContaining({ id: game.id, live_home_score: 3, live_away_score: 2 })]);
    await post(`${live}/events`, { deviceId: deviceA, events: [play('points', hawks.id, roster[hawks.id][0])] }, keeper.auth).expect(400);
    await post(`${live}/events`, { deviceId: deviceA, events: [play('rebound', hawks.id, roster[owls.id][0])] }, keeper.auth).expect(400);
    await post(`${live}/events`, { deviceId: deviceA, events: [play('timeout', hawks.id, roster[hawks.id][0])] }, keeper.auth).expect(400);
    expect((await post(`${live}/events/${three.id}/void`, { deviceId: deviceA }, keeper.auth).expect(201)).body.home.score).toBe(0);

    await post(`${live}/events`, { deviceId: deviceB, events: [play('points', hawks.id, roster[hawks.id][0], { points: 2 })] }, keeper.auth).expect(409);
    const claimed = (await post(`${live}/claim`, { deviceId: deviceB }).expect(201)).body;
    await post(`${live}/events`, { deviceId: deviceA, events: [play('points', hawks.id, roster[hawks.id][0], { points: 2 })] }, keeper.auth).expect(409);

    const clock = (running: boolean, remainingMs: number) => post(`${live}/clock`, { deviceId: deviceB, epoch: claimed.table.clockEpoch, running, remainingMs, at: new Date().toISOString() });
    expect((await clock(true, 400000).expect(201)).body.clock.running).toBe(true);
    await post(`${live}/period`, { deviceId: deviceB }).expect(400);
    await clock(false, 0).expect(201);
    const second = (await post(`${live}/period`, { deviceId: deviceB }).expect(201)).body;
    expect(second).toMatchObject({ period: 2, clock: { remainingMs: 600000 }, away: { teamFouls: 0 } });
    await post(`${live}/events`, { deviceId: deviceB, events: [play('points', hawks.id, roster[hawks.id][1], { points: 2, period: 2 })] }).expect(201);
    await post(`${live}/finish`, { deviceId: deviceB }).expect(400);
    const overtime = (await post(`${live}/period`, { deviceId: deviceB }).expect(201)).body;
    expect(overtime).toMatchObject({ period: 3, clock: { remainingMs: 300000 } });
    await post(`${live}/events`, { deviceId: deviceB, events: [play('points', owls.id, roster[owls.id][1], { points: 1, period: 3 }), play('rebound', owls.id, roster[owls.id][1], { period: 3 })] }).expect(201);
    await post(`${live}/period`, { deviceId: deviceB }).expect(400);
    const finished = (await post(`${live}/finish`, { deviceId: deviceB }).expect(201)).body;
    expect(finished).toMatchObject({ status: 'completed', finalScore: { home: 2, away: 3 },
      periodScores: [{ period: 1, home: 0, away: 2 }, { period: 2, home: 2, away: 0 }, { period: 3, home: 0, away: 1 }] });
    // Both Owls scorers have an efficiency of 2, so the one with more points is the best player.
    expect(finished.bestPlayer).toMatchObject({ rosterId: roster[owls.id][0], seasonTeamId: owls.id, teamName: 'Owls', points: 2 });
    const stats = await db.selectFrom('league.player_game_stats').selectAll().where('game_id', '=', game.id).execute();
    expect(stats.filter((row) => row.best_player).map((row) => row.roster_id)).toEqual([roster[owls.id][0]]);
    expect(stats.find((row) => row.roster_id === roster[owls.id][1])).toMatchObject({ points: 1, rebounds: 1, fouls: 1 });
    // Undo removes the statistic, not the recorded appearance.
    expect(stats.find((row) => row.roster_id === roster[hawks.id][0])).toMatchObject({ points: 0, rebounds: 0, fouls: 0 });
    expect((await get(`/seasons/${season.id}/standings`).expect(200)).body[0]).toMatchObject({ id: owls.id, wins: 1 });
    await post(`/games/${game.id}/forfeit`, { forfeitingTeamId: hawks.id }).expect(400);

    await post(`${live}/reopen`, {}, keeper.auth).expect(404);
    expect((await post(`${live}/reopen`, {}).expect(201)).body).toMatchObject({ status: 'live', period: 3, scorer: null, bestPlayer: null });
    expect(await db.selectFrom('league.player_game_stats').select('id').where('game_id', '=', game.id).execute()).toEqual([]);
    await post(`${live}/events`, { deviceId: deviceB, events: [play('points', hawks.id, roster[hawks.id][0], { points: 2, period: 3 })] }).expect(409);
    await post(`${live}/claim`, { deviceId: deviceA }, keeper.auth).expect(201);
    await post(`${live}/events`, { deviceId: deviceA, events: [play('points', hawks.id, roster[hawks.id][0], { points: 3, period: 3 })] }, keeper.auth).expect(201);
    const refinished = (await post(`${live}/finish`, { deviceId: deviceA }, keeper.auth).expect(201)).body;
    expect(refinished).toMatchObject({ finalScore: { home: 5, away: 3 }, bestPlayer: { rosterId: roster[hawks.id][0], teamName: 'Hawks', points: 3 } });
    const results = (await get(`/seasons/${season.id}/games?scope=season&status=completed`).expect(200)).body.items;
    expect(results).toEqual([expect.objectContaining({ id: game.id, best_player: expect.objectContaining({ points: 3 }) })]);
    const leaders = (await get(`/seasons/${season.id}/dashboard`).expect(200)).body.leaders;
    expect(leaders.points[0]).toMatchObject({ rosterId: roster[hawks.id][0], perGame: 3, teamName: 'Hawks', games: 1 });
    expect(leaders.rebounds).toEqual([expect.objectContaining({ rosterId: roster[owls.id][1], perGame: 1 })]);
    // A separate game runs a shot clock on a one-person table, then hands both clocks to a clock operator.
    expect(started.shotClock).toBeNull();
    expect(started.table).toMatchObject({ mode: 'solo', clockOperator: null });
    const newGame = async () => (await db.insertInto('league.games').values({ season_id: season.id, division_id: open.id, home_season_team_id: hawks.id, away_season_team_id: owls.id, stage: 'preliminary', status: 'scheduled', scheduled_at: new Date() }).returning('id').executeTakeFirstOrThrow()).id;
    const shotLive = `/games/${await newGame()}/live`;
    const tick = (device: string, epoch: number, running: boolean, remainingMs: number, at: number) => post(`${shotLive}/clock`, { deviceId: device, epoch, running, remainingMs, at: new Date(at).toISOString() });
    const shotCmd = (device: string, epoch: number, remainingMs: number, running: boolean, at: number, visible = true) =>
      post(`${shotLive}/shot-clock`, { deviceId: device, commandId: randomUUID(), epoch, remainingMs, running, visible, at: new Date(at).toISOString() });
    await post(`${shotLive}/start`, { deviceId: deviceA, ...format, shotClockEnabled: true, shotClockFullSeconds: 0 }).expect(400);
    await post(`${shotLive}/start`, { deviceId: deviceA, ...format, tableMode: 'trio' }).expect(400);
    let state = (await post(`${shotLive}/start`, { deviceId: deviceA, ...format, shotClockEnabled: true }).expect(201)).body;
    expect(state.shotClock).toMatchObject({ fullSeconds: 24, shortSeconds: 14, remainingMs: 24000, running: false, visible: true });
    expect(state.shotClock).not.toHaveProperty('epoch');
    expect(state.table).toMatchObject({ mode: 'solo', clockEpoch: expect.any(Number), scorerConnected: true, clockOperator: null });
    const epoch = state.table.clockEpoch;
    const cmd = { deviceId: deviceA, commandId: randomUUID(), epoch, remainingMs: 20000, running: true, visible: true, at: new Date(Date.now() - 5000).toISOString() };
    await post(`${shotLive}/shot-clock`, cmd).expect(400);
    await post(`${shotLive}/clock`, { deviceId: deviceA, running: true, remainingMs: 500000, at: new Date().toISOString() }).expect(409);
    await tick(deviceA, epoch, true, 500000, Date.now() - 10000).expect(201);
    await post(`${shotLive}/shot-clock`, cmd).expect(201);
    await post(`${shotLive}/shot-clock`, cmd).expect(201);
    const shot = (await tick(deviceA, epoch, false, 495000, Date.now() - 3000).expect(201)).body.shotClock;
    expect(shot.running).toBe(false);
    expect(shot.remainingMs).toBeGreaterThanOrEqual(17900);
    expect(shot.remainingMs).toBeLessThanOrEqual(18100);
    await tick(deviceA, epoch, true, 495000, Date.now() - 4000).expect(409);

    state = (await post(`${shotLive}/table`, { deviceId: deviceA, mode: 'split' }).expect(201)).body;
    expect(state.table).toMatchObject({ mode: 'split', clockOperator: null });
    expect(state.table.clockEpoch).toBeGreaterThan(epoch);
    await post(`${shotLive}/table`, { deviceId: deviceB, mode: 'solo' }).expect(409);
    await tick(deviceA, state.table.clockEpoch, true, 495000, Date.now()).expect(409);
    await post(`${shotLive}/clock/claim`, { deviceId: deviceA }).expect(409);
    state = (await post(`${shotLive}/clock/claim`, { deviceId: deviceB }).expect(201)).body;
    expect(state.table.clockOperator).toMatchObject({ deviceId: deviceB, connected: true });
    expect(state.scorer.deviceId).toBe(deviceA);
    const clockEpoch = state.table.clockEpoch;
    expect((await post(`${shotLive}/heartbeat`, { deviceId: deviceA }).expect(201)).body).toEqual({ ok: true });
    await post(`${shotLive}/heartbeat`, { deviceId: deviceB }).expect(201);
    await post(`${shotLive}/heartbeat`, { deviceId: randomUUID() }).expect(409);
    await post(`${shotLive}/events`, { deviceId: deviceA, events: [play('rebound', hawks.id, roster[hawks.id][0])] }).expect(201);
    await post(`${shotLive}/events`, { deviceId: deviceB, events: [play('rebound', hawks.id, roster[hawks.id][0])] }).expect(409);

    const timeline = Date.now();
    await tick(deviceB, clockEpoch, true, 400000, timeline - 1000).expect(201);
    await shotCmd(deviceB, clockEpoch, 12000, true, timeline - 700).expect(201);
    await shotCmd(deviceB, clockEpoch, 5000, true, timeline - 300, false).expect(201);
    await post(`${shotLive}/period`, { deviceId: deviceA }).expect(400);
    const replayed = (await tick(deviceB, clockEpoch, false, 399500, timeline - 500).expect(201)).body;
    expect(replayed.shotClock).toMatchObject({ remainingMs: 11800, running: false, visible: true });
    expect(replayed.table.clockEpoch).toBe(clockEpoch + 1);
    await shotCmd(deviceB, clockEpoch, 5000, true, Date.now()).expect(409);
    await shotCmd(deviceB, replayed.table.clockEpoch, 11000, false, timeline - 400).expect(201);
    const publicState = await liveSnapshot(db, replayed.gameId, false);
    expect(publicState.table).toBeNull();
    expect(publicState.scorer).toBeNull();

    const periodTwo = (await post(`${shotLive}/period`, { deviceId: deviceA }).expect(201)).body;
    expect(periodTwo.shotClock).toMatchObject({ remainingMs: 24000, running: false });
    expect(periodTwo.table).toMatchObject({ mode: 'split', clockOperator: { deviceId: deviceB }, clockEpoch: replayed.table.clockEpoch + 1 });
    const takeover = (await post(`${shotLive}/claim`, { deviceId: deviceB }).expect(201)).body;
    expect(takeover).toMatchObject({ scorer: { deviceId: deviceB }, table: { mode: 'split', clockOperator: null } });
    await post(`${shotLive}/events`, { deviceId: deviceA, events: [play('rebound', hawks.id, roster[hawks.id][0], { period: 2 })] }).expect(409);
    await post(`${shotLive}/claim`, { deviceId: deviceA }).expect(201);
    await post(`${shotLive}/clock/claim`, { deviceId: deviceB }).expect(201);
    const solo = (await post(`${shotLive}/table`, { deviceId: deviceA, mode: 'solo' }).expect(201)).body;
    expect(solo.table).toMatchObject({ mode: 'solo', clockOperator: null });
    await tick(deviceB, solo.table.clockEpoch, true, 400000, Date.now()).expect(409);
    await post(`${shotLive}/clock/claim`, { deviceId: deviceB }).expect(400);
    await post(`${shotLive}/events`, { deviceId: deviceA, events: [play('points', hawks.id, roster[hawks.id][0], { period: 2, points: 2 })] }).expect(201);
    expect((await post(`${shotLive}/finish`, { deviceId: deviceA }).expect(201)).body.shotClock.running).toBe(false);
    await post(`${shotLive}/heartbeat`, { deviceId: deviceA }).expect(400);
    const reopened = (await post(`${shotLive}/reopen`, {}).expect(201)).body;
    expect(reopened).toMatchObject({ scorer: null, shotClock: { running: false }, table: { mode: 'solo', clockOperator: null } });
    const reacquired = (await post(`${shotLive}/claim`, { deviceId: deviceA }).expect(201)).body;
    await tick(deviceA, reacquired.table.clockEpoch, true, 10000, Date.now() + 5000).expect(201);

    // A two-person table works without a shot clock too.
    const splitLive = `/games/${await newGame()}/live`;
    const split = (await post(`${splitLive}/start`, { deviceId: deviceA, ...format, tableMode: 'split' }).expect(201)).body;
    expect(split).toMatchObject({ shotClock: null, table: { mode: 'split', clockOperator: null } });
    const operator = (await post(`${splitLive}/clock/claim`, { deviceId: deviceB }).expect(201)).body;
    await post(`${splitLive}/clock`, { deviceId: deviceB, epoch: operator.table.clockEpoch, running: true, remainingMs: 600000, at: new Date().toISOString() }).expect(201);
    await post(`${splitLive}/shot-clock`, { deviceId: deviceB, commandId: randomUUID(), epoch: operator.table.clockEpoch, remainingMs: 1000, running: false, visible: true, at: new Date().toISOString() }).expect(400);
    const games = (await get('/scorekeeping/games').expect(200)).body.games;

    // A fifth personal foul disqualifies the player until a foul is undone.
    const fouler = roster[hawks.id][1];
    const fourFouls = Array.from({ length: 4 }, () => play('foul', hawks.id, fouler));
    await post(`${splitLive}/events`, { deviceId: deviceA, events: fourFouls }).expect(201);
    await post(`${splitLive}/events`, { deviceId: deviceA, events: [play('foul', hawks.id, fouler), play('rebound', hawks.id, fouler)] }).expect(400);
    const fifth = play('foul', hawks.id, fouler);
    await post(`${splitLive}/events`, { deviceId: deviceA, events: [fifth] }).expect(201);
    await post(`${splitLive}/events`, { deviceId: deviceA, events: [play('points', hawks.id, fouler, { points: 2 })] }).expect(400);
    await post(`${splitLive}/events`, { deviceId: deviceA, events: [play('timeout', hawks.id, undefined)] }).expect(201);
    await post(`${splitLive}/events/${fifth.id}/void`, { deviceId: deviceA }).expect(201);
    await post(`${splitLive}/events`, { deviceId: deviceA, events: [play('rebound', hawks.id, fouler)] }).expect(201);
    expect(games.find((item: { id: string }) => `/games/${item.id}/live` === splitLive)).toMatchObject({ table_mode: 'split' });

    await post(`/seasons/${season.id}/status`, { status: 'draft' }).expect(400);
  });
});


