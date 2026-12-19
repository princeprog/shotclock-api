import { loginForLeague } from '../../test/league-login';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { AppModule } from '../app.module';
import { AuthMailer } from '../auth/auth-mailer.service';
import { DatabaseService } from '../database/database.service';

const databaseTests = process.env.AUTH_TEST_DB === '1' && /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '') ? describe : describe.skip;

// Reads Server-Sent Events until one snapshot matches.
async function nextSnapshot(reader: ReadableStreamDefaultReader<Uint8Array>, buffer: { text: string }, match: (data: { home: { score: number; players: unknown[] } }) => boolean) {
  const decoder = new TextDecoder();
  for (;;) {
    const events = buffer.text.split('\n\n');
    buffer.text = events.pop() ?? '';
    for (const event of events) {
      const data = event.split('\n').find((line) => line.startsWith('data: '));
      if (event.includes('event: snapshot') && data) {
        const parsed = JSON.parse(data.slice(6));
        if (match(parsed)) return parsed;
      }
    }
    const { value, done } = await reader.read();
    if (done) throw new Error('Stream closed');
    buffer.text += decoder.decode(value, { stream: true });
  }
}

databaseTests('public live games against isolated PostgreSQL', () => {
  let app: INestApplication;
  let base = '';
  const emails: { email: string; token: string }[] = [];
  beforeAll(async () => {
    // Exercise the existing pre-cutover flow on the disposable database.
    process.env.INVITE_ONLY = 'false';
    process.env.AUTH_JWT_SECRET = 'integration-test-secret-with-at-least-32-bytes';
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AuthMailer)
      .useValue({ send: async (email: string, _purpose: string, token: string) => { emails.push({ email, token }); }, notice: async () => {}, sendInvitation: async () => {} }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterAll(async () => { await app?.close(); });

  it('shows a published game and streams its live score as plays are recorded', async () => {
    const email = `${randomUUID()}@example.test`;
    const password = 'correct-horse-battery-123';
    await request(app.getHttpServer()).post('/auth/register').send({ email, password }).expect(200);
    await request(app.getHttpServer()).post('/auth/verify-email').send({ token: emails.find((e) => e.email === email)!.token }).expect(200);
    const auth = `Bearer ${(await loginForLeague(app.getHttpServer(), { email, password })).body.accessToken}`;
    const post = (url: string, body: object) => request(app.getHttpServer()).post(`/league${url}`).set('Authorization', auth).send(body);
    const get = (url: string) => request(app.getHttpServer()).get(`/league${url}`).set('Authorization', auth);
    const org = (await post('/organizations', { name: 'Public live' }).expect(201)).body;
    const league = (await post(`/organizations/${org.id}/leagues`, { name: 'Public live league' }).expect(201)).body;
    const season = (await post(`/leagues/${league.id}/seasons`, { name: 'Public live season', startDate: '2026-01-01' }).expect(201)).body;
    const open = (await get(`/seasons/${season.id}/divisions`).expect(200)).body[0];
    for (const name of ['Rays', 'Suns']) await post(`/leagues/${league.id}/teams`, { name, seasonId: season.id, divisionId: open.id }).expect(201);
    const [rays, suns] = (await get(`/seasons/${season.id}/teams?divisionId=${open.id}`).expect(200)).body as { id: string }[];
    const player = (await post(`/organizations/${org.id}/players`, { firstName: 'Lia', lastName: 'Santos', dateOfBirth: '2000-01-01' }).expect(201)).body;
    const roster = (await post(`/season-teams/${rays.id}/roster`, { playerId: player.id, jerseyNumber: 9 }).expect(201)).body;
    const opponent = (await post(`/organizations/${org.id}/players`, {
      firstName: 'Test', lastName: 'Opponent', dateOfBirth: '2000-01-01',
    }).expect(201)).body;
    const opponentRoster = (await post(`/season-teams/${suns.id}/roster`, { playerId: opponent.id, jerseyNumber: 4 }).expect(201)).body;
    await post(`/seasons/${season.id}/status`, { status: 'active' }).expect(201);
    const game = await app.get(DatabaseService).db.insertInto('league.games').values({ season_id: season.id, division_id: open.id, home_season_team_id: rays.id, away_season_team_id: suns.id, stage: 'preliminary', status: 'scheduled', scheduled_at: new Date() }).returning('id').executeTakeFirstOrThrow();
    const deviceId = randomUUID();
    await post(`/games/${game.id}/live/start`, { deviceId, periodCount: 4, periodMinutes: 10, overtimeMinutes: 5, bonusFouls: 5 }).expect(201);

    const slug = `public-live-${randomUUID().slice(0, 8)}`;
    await request(app.getHttpServer()).get(`/public/leagues/${slug}/seasons/${season.slug}/games/${game.id}`).expect(404);
    await request(app.getHttpServer()).patch(`/league/leagues/${league.id}/publication`).set('Authorization', auth).send({ published: true, slug }).expect(200);
    const detail = (await request(app.getHttpServer()).get(`/public/leagues/${slug}/seasons/${season.slug}/games/${game.id}`).expect(200)).body;
    expect(detail.game).toMatchObject({ status: 'live', scorer: null, home: { name: 'Rays', score: 0, players: [] } });
    const listed = (await request(app.getHttpServer()).get(`/public/leagues/${slug}/seasons/${season.slug}/games?view=upcoming`).expect(200)).body.games;
    expect(listed).toEqual([expect.objectContaining({ id: game.id, status: 'live' })]);

    const db = app.get(DatabaseService).db;
    const root = `/public/leagues/${slug}/seasons/${season.slug}`;
    const consent = (approvedFields: string[]) => post(`/seasons/${season.id}/consents`, {
      playerId: player.id, approvedFields, evidenceReference: 'TEST-913', authority: 'adult',
      consentDate: '2025-01-01', expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }).expect(201);
    const withdraw = (id: string) => request(app.getHttpServer()).delete('/league/consents/' + id)
      .set('Authorization', auth).expect(200);
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(12_000)]);
    const connect = async (suffix: string) => {
      const response = await fetch(`${base}/public/games/${game.id}/${suffix}`, { signal });
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const reader = response.body!.getReader();
      const buffer = { text: '' };
      return (match: Parameters<typeof nextSnapshot>[2]) => nextSnapshot(reader, buffer, match);
    };
    try {
      const live = await connect('live');
      const board = await connect('scoreboard/stream');
      expect((await live(() => true)).home.players).toEqual([]);
      expect((await board(() => true)).home.players).toEqual([]);
      const eventId = randomUUID();
      await post(`/games/${game.id}/live/events`, { deviceId, events: [{ id: eventId, kind: 'points', points: 3, seasonTeamId: rays.id, rosterId: roster.id, period: 1, clockMs: 500000, recordedAt: new Date().toISOString() }] }).expect(201);
      const anonymous = await live(data => data.home.score === 3);
      expect(anonymous.plays).toMatchObject([{ player: null, rosterId: null, points: 3 }]);
      for (const value of [eventId, player.id, roster.id, 'Lia Santos']) expect(JSON.stringify(anonymous)).not.toContain(value);
      expect((await board(data => data.home.score === 3)).home.players).toEqual([]);

      const grant = (await consent(['name', 'stats', 'jersey', 'plays'])).body;
      const published = await live(data => data.home.players.length === 1);
      expect(published.plays[0].player).toBe('Lia Santos');
      expect(published.home.players[0]).toMatchObject({ name: 'Lia Santos', jersey: 9, points: 3 });
      expect(JSON.stringify(published)).not.toContain('TEST-913');
      expect((await board(data => data.home.players.length === 1)).home.players).toEqual([{ jersey: 9, points: 3, fouls: 0 }]);

      await withdraw(grant.id);
      const redacted = await live(data => !data.home.players.length);
      expect(redacted.version).toBe(published.version);
      expect(redacted.home.score).toBe(3);
      expect(redacted.plays[0].player).toBeNull();
      expect((await board(data => !data.home.players.length)).home.score).toBe(3);

      // No notification and no play: expiry must clear both connected displays.
      const temporary = (await consent(['name', 'stats', 'jersey'])).body;
      expect((await live(data => !!data.home.players.length)).plays[0].player).toBeNull();
      await board(data => !!data.home.players.length);
      await db.updateTable('league.publication_consents').set({ expires_at: new Date(Date.now() + 250) }).where('id', '=', temporary.id).execute();
      expect((await live(data => !data.home.players.length)).home.score).toBe(3);
      expect((await board(data => !data.home.players.length)).home.score).toBe(3);
    } finally { abort.abort(); }
    await consent(['name', 'stats']);
    expect((await request(app.getHttpServer()).get(`/public/leagues/${slug}/seasons/${season.slug}/games?view=upcoming`).expect(200)).body.games[0].home.score).toBe(3);

    for (let period = 1; period < 4; period += 1) await post(`/games/${game.id}/live/period`, { deviceId }).expect(201);
    await post(`/games/${game.id}/live/finish`, { deviceId }).expect(201);
    const finalGame = async () => (await request(app.getHttpServer()).get(root + '/games/' + game.id).expect(200)).body.game;
    expect((await finalGame()).bestPlayer).toMatchObject({ name: 'Lia Santos', jersey: null });
    const leaders = (await request(app.getHttpServer()).get(`/public/leagues/${slug}/seasons/${season.slug}/stats/players`).expect(200)).body;
    expect(leaders.players).toEqual([expect.objectContaining({ player: { rosterId: roster.id, name: 'Lia Santos', jersey: null }, team: expect.objectContaining({ id: rays.id, name: 'Rays' }), games: 1, perGame: expect.objectContaining({ points: 3 }) })]);
    expect((await request(app.getHttpServer()).get(`/public/leagues/${slug}/seasons/${season.slug}/teams/${rays.id}`).expect(200)).body.players[0].totals.points).toBe(3);
    // A zero-stat appearance counts exactly once, even when the final is reopened.
    const nextGame = (await post(`/seasons/${season.id}/games`, {
      homeTeamId: rays.id, awayTeamId: suns.id, scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
    }).expect(201)).body;
    const next = '/games/' + nextGame.id + '/live';
    const standings = async () => (await request(app.getHttpServer()).get(root + '/stats/players').expect(200)).body.players;
    await post(next + '/start', { deviceId, periodCount: 1, periodMinutes: 10, overtimeMinutes: 5, bonusFouls: 5 }).expect(201);
    await post(next + '/participation', { deviceId, rosterId: roster.id, status: 'played' }).expect(201);
    await post(next + '/events', { deviceId, events: [{
      id: randomUUID(), kind: 'points', points: 2, seasonTeamId: suns.id, rosterId: opponentRoster.id,
      period: 1, clockMs: 500000, recordedAt: new Date().toISOString(),
    }] }).expect(201);
    await post(next + '/finish', { deviceId }).expect(201);
    const bothGames = [expect.objectContaining({ games: 2, perGame: expect.objectContaining({ points: 1.5 }) })];
    expect(await standings()).toEqual(bothGames);
    const box = (await request(app.getHttpServer()).get(root + '/games/' + nextGame.id).expect(200)).body.game;
    expect(box.home.players).toMatchObject([{ name: 'Lia Santos', points: 0 }]);
    expect(box.away).toMatchObject({ score: 2, players: [] });
    await post(next + '/reopen', {}).expect(201);
    expect(await standings()).toEqual(leaders.players);
    await post(next + '/claim', { deviceId }).expect(201);
    await post(next + '/finish', { deviceId }).expect(201);
    expect(await standings()).toEqual(bothGames);

    await db.updateTable('league.organization_players').set({ processing_restricted_at: new Date() })
      .where('organization_id', '=', org.id).where('player_id', '=', player.id).execute();
    const restricted = await finalGame();
    expect(restricted.bestPlayer).toBeNull();
    expect(restricted.home).toMatchObject({ score: 3, players: [] });
    expect(JSON.stringify(restricted)).not.toContain(roster.id);
    for (const path of ['/stats/players', '/teams/' + rays.id]) {
      const response = await request(app.getHttpServer()).get(root + path).expect(200).expect('Cache-Control', /no-store/);
      expect(response.body.players).toEqual([]);
    }
  }, 20_000);
});

