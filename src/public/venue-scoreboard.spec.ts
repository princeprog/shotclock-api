import { publicGame, scoreboard, venueBoard } from './player-publication';

type Snapshot = Parameters<typeof scoreboard>[0];
const line = (rosterId: string, jersey: number | null, points: number, fouls: number, participation: string) =>
  ({ rosterId, name: `Player ${rosterId}`, jersey, participation, points, rebounds: 2, assists: 1, steals: 0, blocks: 0, turnovers: 0, fouls });
const side = (players: ReturnType<typeof line>[]) => ({ seasonTeamId: 'team', name: 'Rays', score: 12, teamFouls: 3, inBonus: false, timeouts: 1, players });
const game = {
  gameId: 'game', live: true, plays: [], version: 4, status: 'live', leagueName: 'League', seasonName: 'Season', period: 2, format: {}, finalScore: null,
  home: side([line('a', 4, 10, 2, 'played'), line('b', 7, 0, 0, 'dnp'), line('c', null, 2, 5, 'unmarked')]),
  away: side([]), timing: null,
} as unknown as Snapshot;

describe('venue scoreboard', () => {
  it('lists players by jersey with points and fouls, without names or players who did not play', () => {
    expect(venueBoard(game, new Map(), null).home.players).toEqual([]);
    expect(venueBoard(game, new Map([['a', ['jersey']]]), null).home.players).toEqual([]);
    const grants = new Map(['a', 'b', 'c'].map(id => [id, ['jersey', 'stats']]));
    const board = venueBoard(game, grants, null);
    expect(board.home.players).toEqual([{ jersey: 4, points: 10, fouls: 2 }]);
    expect(board.home.score).toBe(12);
    expect(publicGame(game, grants, null).home.players).toEqual([]);
    expect(JSON.stringify(board)).not.toContain('Player ');
    expect(board.away.players).toEqual([]);
  });

  it('preserves played zero lines and hides unapproved jerseys, IDs, attribution and best player', () => {
    const snapshot = {
      ...game, home: side([line('zero', 0, 0, 0, 'played'), line('hidden', 9, 12, 0, 'played')]),
      bestPlayer: line('hidden', 9, 12, 0, 'played'),
      plays: [{ id: 'private', sequence: 8, player: 'Player hidden', rosterId: 'hidden', points: 3 }],
    } as unknown as Snapshot;
    const result = publicGame(snapshot, new Map([['zero', ['name', 'stats']]]), null);
    expect(result.home.players).toMatchObject([{ rosterId: 'zero', points: 0, jersey: null }]);
    expect(result.bestPlayer).toBeNull();
    expect(result.plays).toMatchObject([{ rosterId: null, player: null, points: 3 }]);
    expect(JSON.stringify(result)).not.toMatch(/hidden|private/);
    expect(result.home.score).toBe(12);
  });

  it('keeps team totals free of player data for timekeepers', () => {
    expect(scoreboard(game).home).not.toHaveProperty('players');
  });
});
