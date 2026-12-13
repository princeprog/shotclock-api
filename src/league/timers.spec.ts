import { advance, initialTimers, reading } from './timers';

describe('venue clocks', () => {
  const base = initialTimers(60000, 60, 24, 14);
  const run = advance(base, 'start', 1000);
  it('lets the game continue after shot expiry and resets during play', () => {
    expect(reading(run, 26000)).toMatchObject({ game: 35000, shot: 0 });
    const next = advance(run, 'short', 26000);
    expect(reading(next, 27000)).toMatchObject({ game: 34000, shot: 13000 });
    expect(reading(advance(next, 'pause', 28000), 39000)).toMatchObject({ game: 33000, shot: 12000 });
  });
  it('pauses both during a timeout, never auto-resumes and respects shot pause', () => {
    const timeout = advance(run, 'timeout', 2000);
    expect(reading(timeout, 63000)).toMatchObject({ game: 59000, shot: 23000, timeout: 0 });
    expect(() => advance(timeout, 'start', 3000)).toThrow();
    const hold = advance(run, 'holdShot', 2000);
    expect(reading(advance(advance(hold,'pause',3000),'start',4000),5000).shot).toBe(23000);
  });
  it('stops at the period boundary, including after a suspended browser resumes', () => {
    const final = advance(run, 'full', 59000);
    expect(reading(final, 76000)).toMatchObject({ game: 0, shot: 22000 });
    expect(() => advance(final, 'start', 76000)).toThrow();
  });
  it('rejects invalid corrections and shot commands in game-only mode', () => {
    expect(() => advance(base,'setGame',1000,61000)).toThrow();
    expect(() => advance(run,'setShot',2000,3000)).toThrow();
    expect(() => advance(initialTimers(60000,60),'full',1000)).toThrow();
  });
});
