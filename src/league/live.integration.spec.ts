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
    // Exercise the existing pre-cutover flow on the disposable database.
    process.env.ENABLE_GAME_TIMING = 'true';
    process.env.INVITE_ONLY = 'false';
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
    expect(started).toMatchObject({ status: 'live', period: 1, clock: null, home: { score: 0, players: [expect.objectContaining({ jersey: 4 }), expect.objectContaining({ jersey: 5 })] } });
    await post(`${live}/start`, { deviceId: deviceB, ...format }, keeper.auth).expect(409);
    await post(`/games/${game.id}/score`, { homeScore: 1, awayScore: 0 }).expect(400);
    await request(app.getHttpServer()).patch(`/league/games/${game.id}`).set('Authorization', owner.auth).send({ scheduledAt: new Date().toISOString() }).expect(400);

    const play = (kind: string, team: string, player: string | undefined, extra: object = {}) => ({ id: randomUUID(), kind, seasonTeamId: team, rosterId: player, period: 1, clockMs: 500000, recordedAt: new Date().toISOString(), ...extra });
    const three = play('points', hawks.id, roster[hawks.id][0], { points: 3 });
    // A second account on the same tablet must claim scoring before recording plays.
    await post(`${live}/events`, { deviceId: deviceA, events: [three] }, owner.auth).expect(409);
    expect(started.scorer.userId).toBeTruthy();
    const batch = [three, play('assist', hawks.id, roster[hawks.id][1]), play('points', owls.id, roster[owls.id][0], { points: 2 }), play('foul', owls.id, roster[owls.id][1]), play('foul', owls.id, roster[owls.id][0]), play('timeout', hawks.id, undefined)];
    await post(`${live}/events`, { deviceId: deviceA, events: batch }, keeper.auth).expect(201);
    const repeated = (await post(`${live}/events`, { deviceId: deviceA, events: batch }, keeper.auth).expect(201)).body;
    expect(repeated).toMatchObject({ home: { score: 3, timeouts: 1, inBonus: true }, away: { score: 2, teamFouls: 2 } });
    expect(repeated.plays).toHaveLength(6);
    const listed = (await get(`/seasons/${season.id}/games?scope=season&status=scheduled`).expect(200)).body.items;
    expect(listed).toEqual([expect.objectContaining({ id: game.id, status: 'live', live_scored: true, live_home_score: 3, live_away_score: 2 })]);
    expect((await get(`/seasons/${season.id}/dashboard`).expect(200)).body.live).toEqual([expect.objectContaining({ id: game.id, live_home_score: 3, live_away_score: 2 })]);
    // Invalid plays come back with their reason, and the valid play beside them is still saved.
    const invalid = [play('points', hawks.id, roster[hawks.id][0]), play('rebound', hawks.id, roster[owls.id][0]), play('timeout', hawks.id, roster[hawks.id][0])];
    const steal = play('steal', owls.id, roster[owls.id][0]);
    const mixed = (await post(`${live}/events`, { deviceId: deviceA, events: [...invalid, steal] }, keeper.auth).expect(201)).body;
    expect(mixed.rejected).toEqual([
      { id: invalid[0].id, error: 'Points must be 1, 2 or 3 for a scoring play' },
      { id: invalid[1].id, error: 'Choose a player from that team’s roster' },
      { id: invalid[2].id, error: 'A timeout belongs to the team, not a player' },
    ]);
    expect(mixed.plays[0]).toMatchObject({ id: steal.id, kind: 'steal' });
    await post(`${live}/events/${steal.id}/void`, { deviceId: deviceA }, keeper.auth).expect(201);
    await post(`${live}/events/${invalid[0].id}/void`, { deviceId: deviceA }, keeper.auth).expect(400);
    expect((await post(`${live}/events/${three.id}/void`, { deviceId: deviceA }, keeper.auth).expect(201)).body.home.score).toBe(0);

    await post(`${live}/events`, { deviceId: deviceB, events: [play('points', hawks.id, roster[hawks.id][0], { points: 2 })] }, keeper.auth).expect(409);
    await post(`${live}/claim`, { deviceId: deviceB }).expect(201);
    await post(`${live}/events`, { deviceId: deviceA, events: [play('points', hawks.id, roster[hawks.id][0], { points: 2 })] }, keeper.auth).expect(409);

    // Legacy running clocks must never block period advancement after the controls retire.
    await db.updateTable('league.game_live_states').set({ clock_running_since: new Date(), table_mode: 'split', clock_device_id: deviceA }).where('game_id', '=', game.id).execute();
    const second = (await post(`${live}/period`, { deviceId: deviceB }).expect(201)).body;
    expect(second).toMatchObject({ period: 2, clock: null, away: { teamFouls: 0 } });
    await post(`${live}/events`, { deviceId: deviceB, events: [play('points', hawks.id, roster[hawks.id][1], { points: 2, period: 2 })] }).expect(201);
    await post(`${live}/finish`, { deviceId: deviceB }).expect(400);
    const overtime = (await post(`${live}/period`, { deviceId: deviceB }).expect(201)).body;
    expect(overtime).toMatchObject({ period: 3, clock: null });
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
    // Retired endpoints reject old clients, while legacy split-table games still support stats.
    for (const action of ['clock', 'shot-clock', 'table', 'heartbeat']) {
      await post(`${live}/${action}`, { deviceId: deviceA }).expect(404);
    }
    await post(`${live}/clock/claim`,{deviceId:deviceA}).expect(400);
    const legacy = await db.insertInto('league.games').values({ season_id: season.id, division_id: open.id, home_season_team_id: hawks.id, away_season_team_id: owls.id, stage: 'preliminary', status: 'scheduled', scheduled_at: new Date() }).returning('id').executeTakeFirstOrThrow();
    const splitLive = `/games/${legacy.id}/live`;
    await post(`${splitLive}/start`, { deviceId: deviceA, ...format, tableMode: 'split' }).expect(400);
    await post(`${splitLive}/start`, { deviceId: deviceA, ...format, shotClockEnabled: true }).expect(400);
    await post(`${splitLive}/start`, { deviceId: deviceA, ...format }).expect(201);
    await db.updateTable('league.game_live_states').set({ table_mode: 'split', clock_device_id: deviceB, clock_user_id: (await db.selectFrom('league.organizations').select('owner_user_id').where('id', '=', org.id).executeTakeFirstOrThrow()).owner_user_id, clock_running_since: new Date() }).where('game_id', '=', legacy.id).execute();
    await db.insertInto('league.game_shot_clocks').values({ game_id: legacy.id, full_seconds: 24, short_seconds: 14, remaining_ms: 24000, running_since: new Date() }).execute();
    expect((await get(splitLive).expect(200)).body).toMatchObject({ clock: null, shotClock: null, table: null });
    expect(await liveSnapshot(db, legacy.id, false)).toMatchObject({ clock: null, shotClock: null, table: null, scorer: null });
    await post(`${splitLive}/events`, { deviceId: deviceB, events: [play('rebound', hawks.id, roster[hawks.id][0])] }).expect(409);
    const untimed = { ...play('points', hawks.id, roster[hawks.id][0], { points: 2 }), clockMs: null };
    const recorded = (await post(`${splitLive}/events`, { deviceId: deviceA, events: [untimed] }).expect(201)).body;
    expect(recorded.plays[0]).toMatchObject({ id: untimed.id, clockMs: null });
    const fouler = roster[hawks.id][1];
    const fourFouls = Array.from({ length: 4 }, () => play('foul', hawks.id, fouler));
    await post(`${splitLive}/events`, { deviceId: deviceA, events: fourFouls }).expect(201);
    // The fifth foul is saved; the rebound after it is rejected because the player fouled out.
    const fifth = play('foul', hawks.id, fouler);
    const late = play('rebound', hawks.id, fouler);
    expect((await post(`${splitLive}/events`, { deviceId: deviceA, events: [fifth, late] }).expect(201)).body.rejected)
      .toEqual([{ id: late.id, error: 'This player has fouled out, so no more plays can be recorded for them' }]);
    expect((await post(`${splitLive}/events`, { deviceId: deviceA, events: [play('points', hawks.id, fouler, { points: 2 })] }).expect(201)).body.rejected).toHaveLength(1);
    await post(`${splitLive}/events`, { deviceId: deviceA, events: [play('timeout', hawks.id, undefined)] }).expect(201);
    await post(`${splitLive}/events/${fifth.id}/void`, { deviceId: deviceA }).expect(201);
    await post(`${splitLive}/events`, { deviceId: deviceA, events: [play('rebound', hawks.id, fouler)] }).expect(201);

    await post(`${splitLive}/period`, { deviceId: deviceA }).expect(201);
    await db.updateTable('league.game_live_states').set({ clock_running_since: new Date() }).where('game_id', '=', legacy.id).execute();
    expect((await post(`${splitLive}/finish`, { deviceId: deviceA }).expect(201)).body.status).toBe('completed');
    await post(`/seasons/${season.id}/status`, { status: 'draft' }).expect(400);
    const timedGame = await db.insertInto('league.games').values({ season_id: season.id, division_id: open.id, home_season_team_id: hawks.id, away_season_team_id: owls.id, stage: 'preliminary', status: 'scheduled', scheduled_at: new Date() }).returning('id').executeTakeFirstOrThrow();
    const url = `/games/${timedGame.id}/live`;
    const start = {deviceId:deviceA,...format,timingMode:'both'};
    await post(url+'/start',{...start,timingMode:'game'}).expect(400);
    await post(url+'/start',{...start,shortSeconds:25}).expect(400);
    await post(url+'/start',start).expect(201);
    await post(url+'/clock/claim',{deviceId:deviceB,epoch:1},outsider.auth).expect(404);
    const claimed=(await post(url+'/clock/claim',{deviceId:deviceB,epoch:1}).expect(201)).body;
    expect(claimed.timing.epoch).toBe(2);
    expect(claimed.scorer.deviceId).toBe(deviceA);
    const clock={deviceId:deviceB,epoch:2,commandId:randomUUID(),revision:1,at:Date.now(),action:'start'};
    await post(url+'/clock/commands',{...clock,deviceId:deviceA}).expect(409);
    await post(url+'/clock/commands',clock).expect(201);
    expect((await post(url+'/clock/commands',clock).expect(201)).body.timing.revision).toBe(2);
    await post(url+'/period',{deviceId:deviceA,revision:2,early:true}).expect(409);
    await post(url+'/clock/commands',{...clock,commandId:randomUUID(),revision:2,action:'pause',at:Date.now()}).expect(201);
    await post(url+'/period',{deviceId:deviceA,revision:3}).expect(409);
    const next=(await post(url+'/period',{deviceId:deviceA,revision:3,early:true}).expect(201)).body;
    expect(next.timing.game).toEqual({ms:600000,since:null});
    expect(next.timing.shot.ms).toBe(24000);
    await post(url+'/clock/commands',clock).expect(409);
    expect((await liveSnapshot(db,timedGame.id,false)).timing?.operator).toBeNull();
    const display=(await post(url+'/displays',{}).expect(201)).body;
    const api='/public/games/'+timedGame.id;
    const server=app.getHttpServer();
    await request(server).get(api+'/scoreboard').expect(404);
    const pair=()=>request(server).post(api+'/pair').send({code:display.code});
    const session=(await pair().expect(201)).body.token;
    await pair().expect(404);
    const read=()=>request(server).get(api+'/scoreboard').set('Authorization','Bearer '+session);
    const board=(await read().expect(200)).body;
    // Venue boards list players by jersey number with points and fouls only, never names.
    expect(board.home.players.length).toBeGreaterThan(0);
    expect(board.home.players.map((player: object) => Object.keys(player).sort())).toEqual(board.home.players.map(() => ['fouls', 'jersey', 'points']));
    expect(board).not.toHaveProperty('scorer');
    expect(board.timing.operator).toBeNull();
    await request(server).delete('/league'+url+'/displays/'+display.id).set('Authorization',owner.auth).expect(200);
    await read().expect(404);
    const other = {deviceId:deviceA,epoch:3};
    await post(url+'/clock/claim',other).expect(409);
    const solo=(await post(url+'/clock/claim',{...other,takeover:true}).expect(201)).body;
    expect(solo.timing.operator.deviceId).toBe(solo.scorer.deviceId);
    await post(url+'/clock/heartbeat',{deviceId:deviceB,epoch:3}).expect(409);
    await post(url+'/clock/heartbeat',{deviceId:deviceA,epoch:4}).expect(201);
    const inbound = { ...clock, deviceId: deviceA, epoch: 4, commandId: randomUUID(), revision: 5, at: Date.now(), action: 'resetAndHold' };
    await post(url+'/clock/commands',{...inbound,action:'hideShot'}).expect(400);
    await post(url+'/clock/commands',inbound).expect(201);
    const replay = (await post(url+'/clock/commands',inbound).expect(201)).body;
    expect(replay.timing.revision).toBe(6);
    expect(replay.timing.shot).toMatchObject({ ms: 24000, since: null, armed: false });
    await db.updateTable('league.game_live_states').set({clock_seen_at:new Date(Date.now()-30000)}).where('game_id','=',timedGame.id).execute();
    expect((await liveSnapshot(db,timedGame.id,false)).timing?.operatorOffline).toBe(true);
    await post(url+'/period',{deviceId:deviceA,revision:6,early:true}).expect(409);
    await post(url+'/clock/release',{deviceId:deviceA,epoch:4}).expect(201);
    const timedOvertime=(await post(url+'/period',{deviceId:deviceA,revision:7,early:true}).expect(201)).body;
    expect(timedOvertime.timing.shot.armed).toBe(true);
    await post(url+'/events',{deviceId:deviceA,events:[play('points',hawks.id,roster[hawks.id][0],{points:2,period:3,clockMs:1200})]}).expect(201);
    const final=(await post(url+'/finish',{deviceId:deviceA,revision:8,early:true}).expect(201)).body;
    expect(final.status).toBe('completed');
    expect(final.timing.operator).toBeNull();
    expect(final.timing.game.since).toBeNull();

    // The same two officials now split duties in another game.
    const officials = '/leagues/'+league.id+'/scorekeepers';
    const invitePath = '/leagues/'+league.id+'/invitations';
    const members = async () => (await get(officials).expect(200)).body.members as {id:string;role:string;email:string}[];
    const change = (id:string,role:string,auth=owner.auth) => request(server).patch('/league/league-members/'+id).set('Authorization',auth).send({role});
    const original = (await members()).find(m=>m.email===keeperEmail)!;
    expect(original.role).toBe('scorekeeper');
    await change(original.id,'owner').expect(400);
    await change(original.id,'scorekeeper',keeper.auth).expect(404);
    await change(original.id,'statistician').expect(200);
    await post(invitePath,{email:outsider.email,role:'owner'}).expect(400);
    await post(invitePath,{email:outsider.email,role:'statistician'}).expect(201);
    const oldToken = invitations.at(-1)!.token;
    await post(invitePath,{email:outsider.email,role:'timekeeper'}).expect(201);
    await post('/invitations/accept',{token:oldToken},outsider.auth).expect(404);
    const accepted = (await post('/invitations/accept',{token:invitations.at(-1)!.token},outsider.auth).expect(201)).body;
    expect(accepted.role).toBe('timekeeper');
    const timerMember = (await members()).find(m=>m.email===outsider.email)!;
    const splitGame=await db.insertInto('league.games').values({season_id:season.id,division_id:open.id,home_season_team_id:hawks.id,
      away_season_team_id:owls.id,stage:'preliminary',status:'scheduled',scheduled_at:new Date()}).returning('id').executeTakeFirstOrThrow();
    const table='/games/'+splitGame.id+'/live';
    const postStats=(path:string,body:object)=>post(table+path,body,keeper.auth);
    const time=(path:string,body:object)=>post(table+path,body,outsider.auth);
    await time('/start',start).expect(403);
    await postStats('/start',{...start,controlClock:true}).expect(403);
    const opened=(await postStats('/start',start).expect(201)).body;
    expect(opened.permissions).toMatchObject({score:true,clock:false,displays:false});
    await postStats('/clock/claim',{deviceId:deviceA,epoch:1}).expect(403);
    await postStats('/displays',{}).expect(403);
    await get(table+'/displays',keeper.auth).expect(403);
    await time('/claim',{deviceId:deviceB}).expect(403);
    await time('/period',{deviceId:deviceB}).expect(403);
    await time('/finish',{deviceId:deviceB}).expect(403);
    await get(table+'/events',outsider.auth).expect(403);
    const games = (await get('/scorekeeping/games', outsider.auth).expect(200)).body.games;
    const row = games.find((game: { id: string }) => game.id === splitGame.id);
    expect(row).toMatchObject({role:'timekeeper', permissions:{score:false,clock:true,displays:true}});
    expect(row).not.toHaveProperty('best_player');
    const clockView=(await time('/clock/claim',{deviceId:deviceB,epoch:1}).expect(201)).body;
    expect(clockView.permissions).toMatchObject({score:false,clock:true,displays:true});
    expect(clockView.home).not.toHaveProperty('players');
    expect(clockView).not.toHaveProperty('plays');
    expect(clockView).not.toHaveProperty('scorer');
    const pairId=(await time('/displays',{}).expect(201)).body.id;
    await request(server).delete('/league'+table+'/displays/'+pairId).set('Authorization',keeper.auth).expect(403);
    await postStats('/events',{deviceId:deviceA,events:[play('points',hawks.id,roster[hawks.id][0],{points:2})]}).expect(201);
    const restricted=(await get(table,outsider.auth).expect(200)).body;
    expect(restricted.home.score).toBe(2);
    expect(restricted.home).not.toHaveProperty('players');
    const running=(await time('/clock/commands',{...clock,commandId:randomUUID(),at:Date.now()}).expect(201)).body;
    await change(timerMember.id,'statistician').expect(200);
    await time('/clock/heartbeat',{deviceId:deviceB,epoch:2}).expect(403);
    const released=(await get(table).expect(200)).body;
    expect(released.timing.operator).toBeNull();
    expect(released.timing.game).toEqual(running.timing.game);
    expect(released.timing.shot).toEqual(running.timing.shot);
    expect(released.scorer.deviceId).toBe(deviceA);
    await change(original.id,'timekeeper').expect(200);
    expect((await get(table).expect(200)).body.scorer).toBeNull();
    await postStats('/clock/claim',{deviceId:deviceA,epoch:released.timing.epoch}).expect(201);
    await request(server).delete('/league/league-members/'+original.id).set('Authorization',owner.auth).expect(200);
    await get(table,keeper.auth).expect(404);
    expect((await get(table).expect(200)).body.timing.operator).toBeNull();
  });
  it('cancels a game started by mistake, and leaves discarding recorded plays to the owner', async () => {
    const owner = await account();
    const post = (url: string, body: object, auth = owner.auth) => request(app.getHttpServer()).post(`/league${url}`).set('Authorization', auth).send(body);
    const get = (url: string, auth = owner.auth) => request(app.getHttpServer()).get(`/league${url}`).set('Authorization', auth);
    const db = app.get(DatabaseService).db;
    const org = (await post('/organizations', { name: 'Cancel org' }).expect(201)).body;
    const league = (await post(`/organizations/${org.id}/leagues`, { name: 'Cancel league' }).expect(201)).body;
    const season = (await post(`/leagues/${league.id}/seasons`, { name: 'Cancel season', startDate: '2026-01-01' }).expect(201)).body;
    const open = (await get(`/seasons/${season.id}/divisions`).expect(200)).body[0];
    for (const name of ['Hawks', 'Owls']) await post(`/leagues/${league.id}/teams`, { name, seasonId: season.id, divisionId: open.id }).expect(201);
    const [hawks, owls] = (await get(`/seasons/${season.id}/teams?divisionId=${open.id}`).expect(200)).body as { id: string }[];
    const player = (await post(`/organizations/${org.id}/players`, { firstName: 'Player', lastName: 'One', dateOfBirth: '2000-01-01' }).expect(201)).body;
    const rosterId = (await post(`/season-teams/${hawks.id}/roster`, { playerId: player.id, jerseyNumber: 7 }).expect(201)).body.id;
    await post(`/seasons/${season.id}/status`, { status: 'active' }).expect(201);
    const game = await db.insertInto('league.games').values({ season_id: season.id, division_id: open.id, home_season_team_id: hawks.id, away_season_team_id: owls.id, stage: 'preliminary', status: 'scheduled', scheduled_at: new Date() }).returning('id').executeTakeFirstOrThrow();
    const keeperEmail = `keeper-${randomUUID()}@example.test`;
    await post(`/leagues/${league.id}/invitations`, { email: keeperEmail }).expect(201);
    const keeper = await account(keeperEmail);
    await post('/invitations/accept', { token: invitations.find((item) => item.email === keeperEmail)!.token }, keeper.auth).expect(201);
    const live = `/games/${game.id}/live`;
    const format = { periodCount: 4, periodMinutes: 10, overtimeMinutes: 5, bonusFouls: 5, timingMode: 'both', controlClock: true };
    const device = randomUUID();
    const status = async () => (await db.selectFrom('league.games').select('status').where('id', '=', game.id).executeTakeFirstOrThrow()).status;

    // With nothing recorded, the scorer undoes the start from the scoring device, clocks and all.
    await post(`${live}/start`, { deviceId: device, ...format }, keeper.auth).expect(201);
    await post(`${live}/cancel`, { deviceId: randomUUID(), plays: 0 }, keeper.auth).expect(409);
    expect((await post(`${live}/cancel`, { deviceId: device, plays: 0 }, keeper.auth).expect(201)).body).toMatchObject({ status: 'scheduled', live: false, timing: null });
    expect(await status()).toBe('scheduled');
    expect(await db.selectFrom('league.game_live_states').select('game_id').where('game_id', '=', game.id).executeTakeFirst()).toBeUndefined();
    expect(await db.selectFrom('league.game_shot_clocks').select('game_id').where('game_id', '=', game.id).executeTakeFirst()).toBeUndefined();
    await post(`${live}/cancel`, { deviceId: device, plays: 0 }, keeper.auth).expect(400);

    // Once plays exist, only the owner can discard them, and only the number they were shown.
    await post(`${live}/start`, { deviceId: device, ...format }, keeper.auth).expect(201);
    const basket = { id: randomUUID(), kind: 'points', points: 2, seasonTeamId: hawks.id, rosterId, period: 1, clockMs: 500000, recordedAt: new Date().toISOString() };
    expect((await post(`${live}/events`, { deviceId: device, events: [basket] }, keeper.auth).expect(201)).body).toMatchObject({ recordedPlays: 1 });
    await post(`${live}/cancel`, { deviceId: device, plays: 1 }, keeper.auth).expect(403);
    await post(`${live}/cancel`, { deviceId: randomUUID(), plays: 0 }).expect(409);
    await post(`${live}/cancel`, { deviceId: randomUUID(), plays: 1 }).expect(201);
    expect(await status()).toBe('scheduled');
    expect(await db.selectFrom('league.game_events').select('id').where('game_id', '=', game.id).execute()).toHaveLength(0);
    expect(await db.selectFrom('league.game_participation').select('roster_id').where('game_id', '=', game.id).execute()).toHaveLength(0);
    expect((await post(`${live}/start`, { deviceId: device, ...format }, keeper.auth).expect(201)).body).toMatchObject({ status: 'live', recordedPlays: 0, home: { score: 0 } });
  });
});
