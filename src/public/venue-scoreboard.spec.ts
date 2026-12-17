import { scoreboard, venueBoard } from './venue.service';

type Snapshot = Parameters<typeof scoreboard>[0];
const line = (rosterId: string, jersey: number | null, points: number, fouls: number, participation: string) =>
  ({ rosterId, name: `Player ${rosterId}`, jersey, participation, points, rebounds: 2, assists: 1, steals: 0, blocks: 0, turnovers: 0, fouls });
const side = (players: ReturnType<typeof line>[]) => ({ seasonTeamId: 'team', name: 'Rays', score: 12, teamFouls: 3, inBonus: false, timeouts: 1, players });
const game = {
  gameId: 'game', version: 4, status: 'live', leagueName: 'League', seasonName: 'Season', period: 2, format: {}, finalScore: null,
  home: side([line('a', 4, 10, 2, 'played'), line('b', 7, 0, 0, 'dnp'), line('c', null, 2, 5, 'unmarked')]),
  away: side([]), timing: null,
} as unknown as Snapshot;

describe('venue scoreboard', () => {
  it('lists players by jersey with points and fouls, without names or players who did not play', () => {
    const board = venueBoard(game);
    expect(board.home.players).toEqual([{ jersey: 4, points: 10, fouls: 2 }, { jersey: null, points: 2, fouls: 5 }]);
    expect(JSON.stringify(board)).not.toContain('Player ');
    expect(board.away.players).toEqual([]);
  });

  it('keeps team totals free of player data for timekeepers', () => {
    expect(scoreboard(game).home).not.toHaveProperty('players');
  });
});
