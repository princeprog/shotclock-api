import { ConfigService } from '@nestjs/config';
import { jest } from '@jest/globals';
import type { DatabaseService } from '../database/database.service';

// Control the exact instant a grant expires between two initial reads, with
// no scoring change, database notification or periodic check in between.
let visible = true;
jest.unstable_mockModule('./player-publication', () => ({
  gameVisibility: jest.fn(),
  spectatorViews: async () => ({
    signature: visible ? 'grant' : '',
    game: { version: 1, status: 'live', home: { players: visible ? [{}] : [] } },
    board: { version: 1, home: { players: visible ? [{}] : [] } },
  }),
}));

describe('live stream visibility', () => {
  it('refreshes existing viewers when a new viewer sees a different grant at the same version', async () => {
    // Defer loading until Jest has registered the ESM mock.
    const path = './live-stream.service';
    const { LiveStreamService }: typeof import('./live-stream.service') = await import(path);
    const service = new LiveStreamService({} as DatabaseService, new ConfigService());
    const first: unknown[] = [];
    const second: unknown[] = [];
    jest.useFakeTimers();
    const game = service.stream('ABC', 'a', 1).subscribe(event => first.push(event.data));
    const board = service.stream('abc', 'b', 1, undefined, 'board');
    try {
      await jest.advanceTimersByTimeAsync(0);
      expect(first).toMatchObject([{ home: { players: [{}] } }]);
      visible = false;
      const late = board.subscribe(event => second.push(event.data));
      try {
        await jest.advanceTimersByTimeAsync(300);
        expect(second[0]).toMatchObject({ home: { players: [] } });
        expect(first.at(-1)).toMatchObject({ version: 1, home: { players: [] } });
      } finally { late.unsubscribe(); }
    } finally {
      game.unsubscribe();
      await service.onModuleDestroy();
      jest.useRealTimers();
    }
  });
});
