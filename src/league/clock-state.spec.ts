import { operatorOffline, OPERATOR_SILENCE_MS } from './clock-state';

describe('operatorOffline', () => {
  const now = 100_000;
  const state = (seenAgo: number, running: boolean, timeout = false) => ({
    timing_mode: 'both', clock_device_id: 'device', clock_seen_at: new Date(now - seenAgo),
    clock_running_since: running ? new Date(now - 30_000) : null, timeout_since: timeout ? new Date(now - 10_000) : null,
  });

  it('flags a running clock soon after its operator goes quiet', () => {
    expect(operatorOffline(state(OPERATOR_SILENCE_MS.running - 1, true), now)).toBe(false);
    expect(operatorOffline(state(OPERATOR_SILENCE_MS.running + 1, true), now)).toBe(true);
    expect(operatorOffline(state(OPERATOR_SILENCE_MS.running + 1, false, true), now)).toBe(true);
  });

  it('waits longer when every clock is stopped, and ignores untimed games and unclaimed clocks', () => {
    expect(operatorOffline(state(OPERATOR_SILENCE_MS.running + 1, false), now)).toBe(false);
    expect(operatorOffline(state(OPERATOR_SILENCE_MS.stopped + 1, false), now)).toBe(true);
    expect(operatorOffline({ ...state(60_000, true), timing_mode: 'stats' }, now)).toBe(false);
    expect(operatorOffline({ ...state(60_000, true), clock_device_id: null }, now)).toBe(false);
  });
});
