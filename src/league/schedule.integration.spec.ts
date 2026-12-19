import { loginForLeague } from '../../test/league-login';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';

// This suite writes to PostgreSQL. Never enable it for any other database.
const databaseTests = process.env.AUTH_TEST_DB === '1' &&
  /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '') ? describe : describe.skip;

type PreviewGame = {
  homeTeamId: string; awayTeamId: string; round: number; stage: string;
  scheduledAt: string; venueId: string; durationMinutes: number;
};
type StoredGame = {
  id: string; home_season_team_id: string; away_season_team_id: string;
  stage: string; status: string; home_score: number | null; away_score: number | null;
};

databaseTests('automatic scheduling against disposable PostgreSQL', () => {
  let app: INestApplication;
  const emails: { email: string; token: string }[] = [];

  beforeAll(async () => {
    // Exercise the existing pre-cutover flow on the disposable database.
    process.env.INVITE_ONLY = 'false';
    process.env.AUTH_JWT_SECRET = 'integration-test-secret-with-at-least-32-bytes';
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthMailer)
      .useValue({ send: async (email: string, _purpose: string, token: string) => { emails.push({ email, token }); } })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(async () => { await app?.close(); });

  async function login() {
    const email = `${randomUUID()}@example.test`;
    const password = 'correct-horse-battery-123';
    await request(app.getHttpServer()).post('/auth/register').send({ email, password }).expect(200);
    await request(app.getHttpServer()).post('/auth/verify-email').send({ token: emails.find((item) => item.email === email)!.token }).expect(200);
    const response = await loginForLeague(app.getHttpServer(), { email, password });
    return `Bearer ${response.body.accessToken}`;
  }

  async function fixture() {
    const owner = await login();
    const post = (url: string, body: object = {}, auth = owner) => request(app.getHttpServer()).post(`/league${url}`).set('Authorization', auth).send(body);
    const get = (url: string, auth = owner) => request(app.getHttpServer()).get(`/league${url}`).set('Authorization', auth);
    const patch = (url: string, body: object, auth = owner) => request(app.getHttpServer()).patch(`/league${url}`).set('Authorization', auth).send(body);
    const del = (url: string, auth = owner) => request(app.getHttpServer()).delete(`/league${url}`).set('Authorization', auth);
    const org = (await post('/organizations', { name: 'Scheduling' }).expect(201)).body;
    const league = (await post(`/organizations/${org.id}/leagues`, { name: 'League' }).expect(201)).body;
    const season = (await post(`/leagues/${league.id}/seasons`, { name: 'Season' }).expect(201)).body;
    const division = (await get(`/seasons/${season.id}/divisions`).expect(200)).body[0];
    const venue = (await post(`/leagues/${league.id}/venues`, { name: 'Court' }).expect(201)).body;
    for (const name of ['Alpha', 'Bravo', 'Charlie', 'Delta']) {
      await post(`/leagues/${league.id}/teams`, { name, seasonId: season.id, divisionId: division.id }).expect(201);
    }
    const teams: { id: string; name: string }[] = (await get(`/seasons/${season.id}/teams?divisionId=${division.id}`).expect(200)).body;
    const availability = { startDate: '2025-02-01', endDate: '2025-02-02',
      windows: [
        { weekdays: [6], startTime: '08:00', endTime: '14:00' },
        { weekdays: [0], startTime: '10:00', endTime: '16:00' },
      ], timeZone: 'UTC', venueIds: [venue.id], durationMinutes: 60, restMinutes: 0 };
    const playoffAvailability = { ...availability, startDate: '2025-02-02' };
    const schedule = `/divisions/${division.id}/schedule`;
    const playoffs = `/divisions/${division.id}/playoffs`;
    const games = async (): Promise<StoredGame[]> => (await get(`/seasons/${season.id}/games?divisionId=${division.id}`).expect(200)).body;
    const score = (id: string, homeScore: number, awayScore: number) => post(`/games/${id}/score`, { homeScore, awayScore });
    const manual = (home: number, away: number, hour: number) => post(`/seasons/${season.id}/games`, {
      homeTeamId: teams[home].id, awayTeamId: teams[away].id, scheduledAt: `2025-02-01T${hour}:00:00Z`, venueId: venue.id,
    });
    const metadata = () => app.get(DatabaseService).db.selectFrom('league.division_schedules').selectAll()
      .where('division_id', '=', division.id).executeTakeFirst();
    return { owner, post, get, patch, del, league, season, division, teams, availability, playoffAvailability, schedule, playoffs, games, score, manual, metadata };
  }

  it('names teams missing from manual preliminaries and rechecks coverage at bracket save', async () => {
    const f = await fixture();
    const input = { availability: f.playoffAvailability };
    await f.post(`${f.playoffs}/preview`, input).expect(400);
    await f.manual(0, 1, 10).expect(201);
    const status = (await f.get(`${f.schedule}/status`).expect(200)).body;
    expect(status).toMatchObject({ manualPreliminaries: true, hasSchedule: false, canGeneratePreliminary: false, playoffStage: null,
      playoffReason: expect.stringMatching(/preliminary game.*Charlie.*Delta/) });
    expect((await f.post(`${f.playoffs}/preview`, input).expect(400)).body.message).toBe(status.playoffReason);
    await f.manual(2, 3, 11).expect(201);
    const { games } = (await f.post(`${f.playoffs}/preview`, input).expect(201)).body;
    expect(await f.metadata()).toBeUndefined();
    await f.post(`/leagues/${f.league.id}/teams`, { name: 'Echo', seasonId: f.season.id, divisionId: f.division.id }).expect(201);
    expect((await f.post(f.playoffs, { ...input, games }).expect(400)).body.message).toMatch(/preliminary game.*Echo/);
    expect(await f.metadata()).toBeUndefined();
    expect(await f.games()).toHaveLength(2);
  });

  it('keeps uneven manual preliminaries and fills the top four only after the last result', async () => {
    const f = await fixture();
    await f.manual(0, 1, 10).expect(201);
    await f.manual(0, 2, 11).expect(201);
    await f.manual(1, 3, 12).expect(201);
    await f.post(`/seasons/${f.season.id}/status`, { status: 'active' }).expect(201);
    const [first, second, last] = await f.games();
    await f.score(first.id, 12, 9).expect(201);
    const before = await f.games();
    const input = { availability: f.playoffAvailability, playoffTeams: 8, thirdPlace: true };
    expect((await f.get(`${f.schedule}/status`).expect(200)).body).toMatchObject({
      manualPreliminaries: true, hasSchedule: false, hasPlayoffGames: false, canGeneratePreliminary: false, playoffStage: 'semifinal',
    });
    const { games }: { games: PreviewGame[] } = (await f.post(`${f.playoffs}/preview`, input).expect(201)).body;
    expect(games.map((game) => game.stage).sort()).toEqual(['final', 'semifinal', 'semifinal', 'third_place']);
    expect(games.filter((game) => game.stage === 'semifinal').map((game) => game.homeTeamId).sort())
      .toEqual([`${f.division.id}:seed-1`, `${f.division.id}:seed-2`]);
    await f.post(f.playoffs, { ...input, games: games.slice(1) }).expect(400);
    expect(await f.metadata()).toBeUndefined();
    await f.post(f.playoffs, { ...input, games }).expect(201);
    const schedule = await f.metadata();
    expect(schedule).toMatchObject({ format: 'manual', playoffs: true, playoff_teams: 4, third_place: true,
      team_ids: f.teams.map((team) => team.id).sort() });
    await f.manual(2, 3, 14).expect(400);
    await f.patch(`/games/${last.id}`, {
      homeTeamId: f.teams[1].id, awayTeamId: f.teams[2].id, scheduledAt: '2025-02-01T12:00:00Z',
    }).expect(400);
    const stored = await f.games();
    expect(stored.filter((game) => game.stage === 'preliminary')).toEqual(before);
    for (const game of stored.filter((game) => game.stage !== 'preliminary')) expect(game).toMatchObject({ schedule_id: schedule!.id });
    await f.post(f.playoffs, { ...input, games }).expect(400);
    await f.post(`/leagues/${f.league.id}/teams`, { name: 'Echo', seasonId: f.season.id, divisionId: f.division.id }).expect(400);
    await f.del(`/games/${last.id}`).expect(400);
    await f.score(second.id, 18, 9).expect(201);
    const semifinals = async () => (await f.games()).filter((game) => game.stage === 'semifinal');
    for (const game of await semifinals()) expect(game).toMatchObject({ home_season_team_id: null, away_season_team_id: null });
    await f.score(last.id, 11, 1).expect(201);
    const standings = (await f.get(`/seasons/${f.season.id}/standings?divisionId=${f.division.id}`).expect(200)).body;
    expect((await semifinals()).map((game) => [game.home_season_team_id, game.away_season_team_id]).sort())
      .toEqual([[standings[0].id, standings[3].id], [standings[1].id, standings[2].id]].sort());
  });

  it('releases manual schedule metadata only after the last playoff game is removed', async () => {
    const f = await fixture();
    await f.manual(0, 1, 10).expect(201);
    await f.manual(2, 3, 11).expect(201);
    const input = { availability: f.playoffAvailability };
    const { games } = (await f.post(`${f.playoffs}/preview`, input).expect(201)).body;
    await f.post(f.playoffs, { ...input, games }).expect(201);
    const stored = await f.games();
    const [one, two] = stored.filter((game) => game.stage === 'semifinal');
    await f.del(`/games/${stored.find((game) => game.stage === 'final')!.id}`).expect(200);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body).toMatchObject({ playoffStage: 'final', hasPlayoffGames: true });
    await f.del(`/games/${one.id}`).expect(200);
    expect(await f.metadata()).toBeDefined();
    await f.del(`/games/${two.id}`).expect(200);
    expect(await f.metadata()).toBeUndefined();
    expect(await f.games()).toHaveLength(2);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body).toMatchObject({ playoffStage: 'semifinal', hasPlayoffGames: false });
  });

  it('isolates schedule status, previews, saves and removal by owner', async () => {
    const f = await fixture();
    const other = await login();
    const input = { format: 'single', playoffs: false, thirdPlace: false, availability: f.availability };
    const preview = (await f.post(`${f.schedule}/preview`, input).expect(201)).body;
    await f.get(`${f.schedule}/status`, other).expect(404);
    await f.post(`${f.schedule}/preview`, input, other).expect(404);
    await f.post(f.schedule, { ...input, games: preview.games }, other).expect(404);
    await f.post(`${f.playoffs}/preview`, { availability: f.availability }, other).expect(404);
    await f.post(f.playoffs, { availability: f.availability, games: preview.games.slice(0, 2) }, other).expect(404);
    expect(await f.games()).toHaveLength(0);
    await f.post(f.schedule, { ...input, games: preview.games }).expect(201);
    const saved = await f.games();
    await f.del(`/games/${saved[0].id}`, other).expect(404);
    expect(await f.games()).toHaveLength(6);
  });

  it('previews and saves each single round robin pairing once and rejects concurrent duplicate saves atomically', async () => {
    const f = await fixture();
    const input = { format: 'single', playoffs: false, thirdPlace: false, availability: f.availability };
    expect((await f.get(`${f.schedule}/status`).expect(200)).body).toMatchObject({ hasSchedule: false, canGeneratePreliminary: true });
    const preview: { games: PreviewGame[] } = (await f.post(`${f.schedule}/preview`, input).expect(201)).body;
    expect(preview.games).toHaveLength(6);
    expect(await f.games()).toHaveLength(0);
    expect(new Set(preview.games.map((game) => [game.homeTeamId, game.awayTeamId].sort().join(':'))).size).toBe(6);
    expect(new Set(preview.games.flatMap((game) => [game.homeTeamId, game.awayTeamId]))).toEqual(new Set(f.teams.map((team) => team.id)));
    expect(preview.games.every((game) => game.stage === 'preliminary')).toBe(true);
    expect(preview.games.map((game) => game.round).sort()).toEqual([1, 1, 2, 2, 3, 3]);
    const attempts = await Promise.all([f.post(f.schedule, { ...input, games: preview.games }), f.post(f.schedule, { ...input, games: preview.games })]);
    expect(attempts.map((response) => response.status).sort()).toEqual([201, 400]);
    expect(attempts.find((response) => response.status === 201)!.body).toEqual({ saved: 6 });
    const saved = await f.games();
    expect(saved).toHaveLength(6);
    expect(new Set(saved.map((game) => [game.home_season_team_id, game.away_season_team_id].sort().join(':'))).size).toBe(6);
    const schedules = await app.get(DatabaseService).db.selectFrom('league.division_schedules').select('id').where('division_id', '=', f.division.id).execute();
    expect(schedules).toHaveLength(1);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body).toMatchObject({ hasSchedule: true, canGeneratePreliminary: false });
  });

  it('rejects a conflicting edited preview without creating a schedule or any games', async () => {
    const f = await fixture();
    const input = { format: 'single', playoffs: false, thirdPlace: false, availability: f.availability };
    const preview: { games: PreviewGame[] } = (await f.post(`${f.schedule}/preview`, input).expect(201)).body;
    const edited = preview.games.map((game, index) => index === 1 ? { ...game, scheduledAt: preview.games[0].scheduledAt } : game);
    await f.post(f.schedule, { ...input, games: edited }).expect(400);
    expect(await f.games()).toHaveLength(0);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body).toMatchObject({ hasSchedule: false, canGeneratePreliminary: true });
    await f.post(f.schedule, { ...input, games: preview.games }).expect(201);
    expect(await f.games()).toHaveLength(6);
  });

  it('does not persist a partial schedule when playing windows have insufficient capacity', async () => {
    const f = await fixture();
    const availability = { ...f.availability, endDate: '2025-02-01', windows: [{ weekdays: [6], startTime: '08:00', endTime: '09:00' }] };
    const response = await f.post(`${f.schedule}/preview`, { format: 'single', playoffs: false, thirdPlace: false, availability }).expect(400);
    expect(response.body.message).toMatch(/Could not schedule (Alpha|Bravo|Charlie|Delta) vs (Alpha|Bravo|Charlie|Delta) in round \d+/);
    expect(response.body.message).toMatch(/1 of 6 games.*5 games remaining.*at most 1 game.*6 games.*No games were saved/);
    expect(await f.games()).toHaveLength(0);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body.hasSchedule).toBe(false);
  });

  it('rechecks a stale preview against an overlapping legacy game in another division', async () => {
    const f = await fixture();
    const input = { format: 'single', playoffs: false, thirdPlace: false, availability: f.availability };
    const preview: { games: PreviewGame[] } = (await f.post(`${f.schedule}/preview`, input).expect(201)).body;
    const other = (await f.post(`/seasons/${f.season.id}/divisions`, { name: 'Other division' }).expect(201)).body;
    for (const name of ['Echo', 'Foxtrot']) await f.post(`/leagues/${f.league.id}/teams`, { name, seasonId: f.season.id, divisionId: other.id }).expect(201);
    const teams: { id: string }[] = (await f.get(`/seasons/${f.season.id}/teams?divisionId=${other.id}`).expect(200)).body;
    await f.post(`/seasons/${f.season.id}/games`, { homeTeamId: teams[0].id, awayTeamId: teams[1].id,
      scheduledAt: preview.games[0].scheduledAt, venueId: f.availability.venueIds[0] }).expect(201);
    await f.post(f.schedule, { ...input, games: preview.games }).expect(400);
    expect(await f.games()).toHaveLength(0);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body.hasSchedule).toBe(false);
  });

  it.each([false, true])('schedules the whole playoff bracket and fills it from semifinal results (third place: %s)', async (thirdPlace) => {
    const f = await fixture();
    const input = { format: 'single', playoffs: true, thirdPlace, availability: f.availability };
    const preview = (await f.post(`${f.schedule}/preview`, input).expect(201)).body;
    await f.post(f.schedule, { ...input, games: preview.games }).expect(201);
    await f.post(`/seasons/${f.season.id}/status`, { status: 'active' }).expect(201);
    const rank = new Map(f.teams.map((team) => [team.id, team.name]));
    const preliminaries = await f.games();
    for (const game of preliminaries) {
      const homeWins = rank.get(game.home_season_team_id)! < rank.get(game.away_season_team_id)!;
      await f.score(game.id, homeWins ? 10 : 0, homeWins ? 0 : 10).expect(201);
    }
    await f.post(`/seasons/${f.season.id}/status`, { status: 'completed' }).expect(400);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body.playoffStage).toBe('semifinal');
    const overlapping = await f.post(`${f.playoffs}/preview`, { availability: f.availability }).expect(400);
    expect(overlapping.body.message).toMatch(/after the last elimination game.*2025-02-01/);
    const bracket: { games: (PreviewGame & { homeName: string; awayName: string })[] } = (await f.post(`${f.playoffs}/preview`, { availability: f.playoffAvailability }).expect(201)).body;
    expect(bracket.games.map((game) => game.stage).sort()).toEqual(thirdPlace ? ['final', 'semifinal', 'semifinal', 'third_place'] : ['final', 'semifinal', 'semifinal']);
    const semis = bracket.games.filter((game) => game.stage === 'semifinal');
    expect(semis.map((game) => game.scheduledAt).sort()).toEqual(['2025-02-02T10:00:00.000Z', '2025-02-02T11:00:00.000Z']);
    const names = semis.map((game) => [rank.get(game.homeTeamId), rank.get(game.awayTeamId)].sort().join(':')).sort();
    expect(names).toEqual(['Alpha:Delta', 'Bravo:Charlie']);
    // Later rounds wait for both semifinals and name the results they take.
    for (const game of bracket.games.filter((item) => item.stage !== 'semifinal')) {
      expect(Date.parse(game.scheduledAt)).toBeGreaterThanOrEqual(Date.parse('2025-02-02T12:00:00.000Z'));
      expect(game.homeName).toMatch(game.stage === 'final' ? / winner$/ : / loser$/);
    }
    await f.post(f.playoffs, { availability: f.availability, games: bracket.games }).expect(400);
    await f.post(f.playoffs, { availability: f.playoffAvailability, games: semis }).expect(400);
    await f.post(f.playoffs, { availability: f.playoffAvailability, games: bracket.games }).expect(201);
    await f.post(`${f.playoffs}/preview`, { availability: f.playoffAvailability }).expect(400);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body.playoffStage).toBeNull();
    const waiting = (await f.games()).filter((game) => game.stage === 'final' || game.stage === 'third_place');
    expect(waiting).toHaveLength(thirdPlace ? 2 : 1);
    expect(waiting.every((game) => game.home_season_team_id === null && game.away_season_team_id === null)).toBe(true);
    await f.score(waiting[0].id, 30, 20).expect(400);
    const venueId = f.availability.venueIds[0];
    const early = await f.patch(`/games/${waiting[0].id}`, { scheduledAt: '2025-02-02T09:00:00Z', venueId, durationMinutes: 60 }).expect(400);
    expect(early.body.message).toMatch(/after the semifinal/);
    await f.patch(`/games/${waiting[0].id}`, { scheduledAt: '2025-02-02T15:00:00Z', venueId, durationMinutes: 60 }).expect(200);
    const alphaBravo = preliminaries.find((game) => [rank.get(game.home_season_team_id), rank.get(game.away_season_team_id)].sort().join(':') === 'Alpha:Bravo')!;
    const alphaHome = rank.get(alphaBravo.home_season_team_id) === 'Alpha';
    await f.score(alphaBravo.id, alphaHome ? 0 : 9999, alphaHome ? 9999 : 0).expect(400);
    await f.score(alphaBravo.id, alphaHome ? 11 : 0, alphaHome ? 0 : 11).expect(201);
    const semifinalGames = (await f.games()).filter((game) => game.stage === 'semifinal');
    expect(semifinalGames).toHaveLength(2);
    for (const game of semifinalGames) await f.score(game.id, 20, 10).expect(201);
    await f.post(`/seasons/${f.season.id}/status`, { status: 'completed' }).expect(400);
    const filled = await f.games();
    const final = filled.find((game) => game.stage === 'final')!;
    expect(new Set([final.home_season_team_id, final.away_season_team_id])).toEqual(new Set(semifinalGames.map((game) => game.home_season_team_id)));
    if (thirdPlace) {
      const third = filled.find((game) => game.stage === 'third_place')!;
      expect(new Set([third.home_season_team_id, third.away_season_team_id])).toEqual(new Set(semifinalGames.map((game) => game.away_season_team_id)));
    }
    // A corrected semifinal moves the new winner into the waiting games until they are played.
    await f.score(semifinalGames[0].id, 10, 20).expect(201);
    const corrected = (await f.games()).find((game) => game.stage === 'final')!;
    expect([corrected.home_season_team_id, corrected.away_season_team_id]).toContain(semifinalGames[0].away_season_team_id);
    await f.score(semifinalGames[0].id, 21, 10).expect(201);
    await f.del(`/games/${semifinalGames[0].id}`).expect(400);
    const finalGames = (await f.games()).filter((game) => game.stage === 'final' || game.stage === 'third_place');
    const finalGame = finalGames.find((game) => game.stage === 'final')!;
    expect([finalGame.home_season_team_id, finalGame.away_season_team_id]).toContain(semifinalGames[0].home_season_team_id);
    await f.score(finalGame.id, 30, 20).expect(201);
    await f.score(semifinalGames[0].id, 10, 21).expect(400);
    if (thirdPlace) {
      await f.post(`/seasons/${f.season.id}/status`, { status: 'completed' }).expect(400);
      await f.score(finalGames.find((game) => game.stage === 'third_place')!.id, 30, 20).expect(201);
    }
    await f.post(`/seasons/${f.season.id}/status`, { status: 'completed' }).expect(201);
    await f.del(`/games/${finalGame.id}`).expect(400);
  });

  it('schedules a seeded bracket before the round robin ends and fills it from the final standings', async () => {
    const f = await fixture();
    const input = { format: 'single', availability: f.availability };
    const preview = (await f.post(`${f.schedule}/preview`, input).expect(201)).body;
    await f.post(f.schedule, { ...input, games: preview.games }).expect(201);
    await f.post(`/seasons/${f.season.id}/status`, { status: 'active' }).expect(201);
    const later = { ...f.availability, startDate: '2025-02-08', endDate: '2025-02-09' };
    const bracket: { games: (PreviewGame & { homeName: string; awayName: string })[] } = (await f.post(`${f.playoffs}/preview`, { availability: later, thirdPlace: true }).expect(201)).body;
    expect(bracket.games.filter((game) => game.stage === 'semifinal').map((game) => `${game.homeName} vs ${game.awayName}`).sort()).toEqual(['1st seed vs 4th seed', '2nd seed vs 3rd seed']);
    expect(bracket.games.find((game) => game.stage === 'final')!.homeName).toBe('1st seed / 4th seed winner');
    await f.post(f.playoffs, { availability: later, thirdPlace: true, games: bracket.games }).expect(201);
    type SeededGame = StoredGame & { home_seed: number | null; away_seed: number | null; home_name: string; away_name: string };
    let stored = await f.games() as SeededGame[];
    const semifinals = stored.filter((game) => game.stage === 'semifinal');
    expect(semifinals.every((game) => game.home_season_team_id === null && game.away_season_team_id === null)).toBe(true);
    expect(semifinals.map((game) => [game.home_seed, game.away_seed]).sort()).toEqual([[1, 4], [2, 3]]);
    expect(semifinals.map((game) => game.home_name).sort()).toEqual(['1st seed', '2nd seed']);
    const preliminaries = stored.filter((game) => game.stage === 'preliminary');
    const late = await f.patch(`/games/${preliminaries[0].id}`, { scheduledAt: '2025-02-09T15:00:00Z', venueId: f.availability.venueIds[0], durationMinutes: 60 }).expect(400);
    expect(late.body.message).toMatch(/before the semifinals start/);
    const rank = new Map(f.teams.map((team) => [team.id, team.name]));
    for (const game of preliminaries) {
      const homeWins = rank.get(game.home_season_team_id)! < rank.get(game.away_season_team_id)!;
      await f.score(game.id, homeWins ? 10 : 0, homeWins ? 0 : 10).expect(201);
    }
    stored = await f.games() as SeededGame[];
    expect(stored.filter((game) => game.stage === 'semifinal').map((game) => `${rank.get(game.home_season_team_id)}:${rank.get(game.away_season_team_id)}`).sort()).toEqual(['Alpha:Delta', 'Bravo:Charlie']);
    expect(stored.find((game) => game.stage === 'final')!.home_name).toMatch(/^Alpha \/ Delta winner$/);
  });

  it('decides playoffs and the third-place game when they are scheduled, not with the round robin', async () => {
    const f = await fixture();
    const input = { format: 'single', availability: f.availability };
    const preview = (await f.post(`${f.schedule}/preview`, input).expect(201)).body;
    await f.post(f.schedule, { ...input, games: preview.games }).expect(201);
    await f.post(`/seasons/${f.season.id}/status`, { status: 'active' }).expect(201);
    for (const game of await f.games()) await f.score(game.id, 10, 0).expect(201);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body).toMatchObject({ playoffStage: 'semifinal', playoffs: false });
    const withThird = (await f.post(`${f.playoffs}/preview`, { availability: f.playoffAvailability, thirdPlace: true }).expect(201)).body;
    expect(withThird.games).toHaveLength(4);
    const bracket = (await f.post(`${f.playoffs}/preview`, { availability: f.playoffAvailability, thirdPlace: false }).expect(201)).body;
    expect(bracket.games.map((game: PreviewGame) => game.stage).sort()).toEqual(['final', 'semifinal', 'semifinal']);
    await f.post(f.playoffs, { availability: f.playoffAvailability, thirdPlace: false, games: withThird.games }).expect(400);
    await f.post(f.playoffs, { availability: f.playoffAvailability, thirdPlace: false, games: bracket.games }).expect(201);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body).toMatchObject({ playoffStage: null, playoffs: true, thirdPlace: false });
    // A saved bracket must be finished before the season can complete.
    await f.post(`/seasons/${f.season.id}/status`, { status: 'completed' }).expect(400);
    for (const game of (await f.games()).filter((item) => item.stage === 'semifinal')) await f.score(game.id, 20, 10).expect(201);
    await f.score((await f.games()).find((item) => item.stage === 'final')!.id, 30, 20).expect(201);
    await f.post(`/seasons/${f.season.id}/status`, { status: 'completed' }).expect(201);
  });

  it('lets a season without playoffs finish after its round robin', async () => {
    const f = await fixture();
    const input = { format: 'single', availability: f.availability };
    const preview = (await f.post(`${f.schedule}/preview`, input).expect(201)).body;
    await f.post(f.schedule, { ...input, games: preview.games }).expect(201);
    await f.post(`/seasons/${f.season.id}/status`, { status: 'active' }).expect(201);
    for (const game of await f.games()) await f.score(game.id, 10, 0).expect(201);
    await f.post(`/seasons/${f.season.id}/status`, { status: 'completed' }).expect(201);
  });

  it('schedules the championship for semifinals that were saved on their own', async () => {
    const f = await fixture();
    const input = { format: 'single', playoffs: true, thirdPlace: true, availability: f.availability };
    const preview = (await f.post(`${f.schedule}/preview`, input).expect(201)).body;
    await f.post(f.schedule, { ...input, games: preview.games }).expect(201);
    await f.post(`/seasons/${f.season.id}/status`, { status: 'active' }).expect(201);
    for (const game of await f.games()) await f.score(game.id, 10, 0).expect(201);
    const bracket = (await f.post(`${f.playoffs}/preview`, { availability: f.playoffAvailability }).expect(201)).body;
    await f.post(f.playoffs, { availability: f.playoffAvailability, games: bracket.games }).expect(201);
    // Leave only the semifinals, as the earlier one-round flow did.
    for (const game of (await f.games()).filter((item) => item.stage === 'final' || item.stage === 'third_place')) await f.del(`/games/${game.id}`).expect(200);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body.playoffStage).toBe('final');
    const semifinals = (await f.games()).filter((game) => game.stage === 'semifinal');
    const next: { games: (PreviewGame & { homeName: string })[] } = (await f.post(`${f.playoffs}/preview`, { availability: f.playoffAvailability }).expect(201)).body;
    expect(next.games.map((game) => game.stage).sort()).toEqual(['final', 'third_place']);
    const semifinalEnd = Math.max(...semifinals.map((game) => Date.parse((game as StoredGame & { scheduled_at: string }).scheduled_at))) + 60 * 60000;
    for (const game of next.games) {
      expect(Date.parse(game.scheduledAt)).toBeGreaterThanOrEqual(semifinalEnd);
      expect(semifinals.map((semifinal) => semifinal.id + ':' + (game.stage === 'final' ? 'winner' : 'loser'))).toContain(game.homeTeamId);
    }
    await f.post(f.playoffs, { availability: f.playoffAvailability, games: next.games }).expect(201);
    for (const game of semifinals) await f.score(game.id, 7, 9).expect(201);
    const final = (await f.games()).find((game) => game.stage === 'final')!;
    expect(new Set([final.home_season_team_id, final.away_season_team_id])).toEqual(new Set(semifinals.map((game) => game.away_season_team_id)));
  });

  it('protects generated participants and clears the schedule only after its last unplayed game is removed', async () => {
    const f = await fixture();
    const input = { format: 'single', playoffs: false, thirdPlace: false, availability: f.availability };
    const preview = (await f.post(`${f.schedule}/preview`, input).expect(201)).body;
    await f.post(f.schedule, { ...input, games: preview.games }).expect(201);
    await f.post(`/leagues/${f.league.id}/teams`, { name: 'Late arrival', seasonId: f.season.id, divisionId: f.division.id }).expect(400);
    const games = await f.games();
    const first = games[0];
    const replacement = f.teams.find((team) => team.id !== first.home_season_team_id && team.id !== first.away_season_team_id)!;
    await f.patch(`/games/${first.id}`, { homeTeamId: first.home_season_team_id, awayTeamId: replacement.id,
      scheduledAt: '2025-02-02T20:00:00Z', venueId: f.availability.venueIds[0] }).expect(400);
    await f.del(`/games/${first.id}`).expect(200);
    // All four teams still appear, but a damaged round robin cannot switch to manual eligibility.
    expect((await f.get(`${f.schedule}/status`).expect(200)).body).toMatchObject({
      hasSchedule: true, manualPreliminaries: false, playoffStage: null, playoffReason: expect.stringMatching(/generated round robin/),
    });
    await f.post(`${f.playoffs}/preview`, { availability: f.playoffAvailability }).expect(400);
    for (const game of games.slice(1)) await f.del(`/games/${game.id}`).expect(200);
    expect(await f.games()).toHaveLength(0);
    expect((await f.get(`${f.schedule}/status`).expect(200)).body).toMatchObject({ hasSchedule: false, canGeneratePreliminary: true });
    await f.post(`/leagues/${f.league.id}/teams`, { name: 'Late arrival', seasonId: f.season.id, divisionId: f.division.id }).expect(201);
  });
});
