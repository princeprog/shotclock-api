// Pure timing rules mirrored by the offline operator. All timestamps use server milliseconds.
export const actions = [
  'start','pause','setGame','full','short','resetAndHold','setShot','holdShot','resumeShot',
  'hideShot','showShot','timeout','holdTimeout','resumeTimeout','cancelTimeout',
  'chargeTimeout','confirmTimeout','declineTimeout',
  'home','away','clear','buzz',
] as const;
export type Action = typeof actions[number];
export type Timer = { ms: number; since: number | null };
export type Timers = {
  periodMs: number; game: Timer;
  shot: (Timer & { full: number; short: number; visible: boolean; armed: boolean }) | null;
  timeoutMs: number; timeout: Timer | null; possession: 'home' | 'away' | null;
};
const stopped = (ms: number): Timer => ({ ms, since: null });
export function initialTimers(periodMs: number, seconds: number, full?: number, short?: number): Timers {
  return { periodMs, game: stopped(periodMs), timeoutMs: seconds * 1000, timeout: null, possession: null,
    shot: full && short ? { ...stopped(full*1000), full: full*1000, short: short*1000, visible:true, armed:true } : null };
}
function left(timer: Timer, at: number) {
  return Math.max(0, timer.ms - (timer.since === null ? 0 : Math.max(0, at - timer.since)));
}
export function reading(state: Timers, at: number) {
  const { game, shot, timeout } = state;
  const end = game.since === null ? at : Math.min(at, game.since + game.ms);
  return { game: left(game,at), shot: shot ? left(shot,end) : null, timeout: timeout ? left(timeout,at) : null };
}
function valid(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
export function advance(state: Timers, action: Action, at: number, ms?: number): Timers {
  const value = reading(state, at);
  const running = state.game.since !== null && value.game > 0;
  const shot = state.shot && { ...state.shot, ms: value.shot!, since: running && value.shot && state.shot.since !== null ? at : null };
  const next: Timers = { ...state, game: { ms: value.game, since: running ? at : null }, shot,
    timeout: value.timeout ? { ms:value.timeout, since:state.timeout?.since == null ? null : at } : null };
  const pause = () => { next.game.since = null; if (shot) shot.since = null; };
  switch(action) {
    case 'start':
      valid(value.game && !next.timeout && !running,'Check game time and end any timeout first.');
      next.game.since = at;
      if (shot?.armed && shot.ms) shot.since = at;
      break;
    case 'pause': pause(); break;
    case 'setGame':
      valid(!running && ms !== undefined && Number.isInteger(ms) && ms >= 0 && ms <= state.periodMs,'Pause and enter a valid period time.');
      next.game = stopped(ms);
      break;
    case 'timeout': pause(); next.timeout = {ms:state.timeoutMs,since:at}; break;
    case 'chargeTimeout': case 'confirmTimeout':
      pause();
      next.timeout = value.timeout ? state.timeout : { ms: state.timeoutMs, since: at };
      break;
    case 'declineTimeout': break;
    case 'holdTimeout': case 'resumeTimeout':
      valid(next.timeout,'No active timeout.');
      next.timeout.since = action === 'holdTimeout' ? null : at;
      break;
    case 'cancelTimeout': next.timeout = null; break;
    case 'home': case 'away': next.possession = action; break;
    case 'clear': next.possession = null; break;
    case 'buzz': break;
    default:
      valid(shot,'No shot clock for this game.');
      switch (action) {
        case 'full': case 'short': case 'resetAndHold':
          shot.visible = true;
          shot.armed = action !== 'resetAndHold';
          shot.ms = action === 'short' ? shot.short : shot.full;
          shot.since = running && shot.armed ? at : null;
          break;
        case 'setShot':
          valid(shot.since === null && ms !== undefined && Number.isInteger(ms) && ms >= 0 && ms <= shot.full,'Pause and enter valid shot time.');
          shot.ms = ms; break;
        case 'hideShot': case 'showShot': shot.visible = action === 'showShot'; break;
        case 'holdShot': shot.since = null; shot.armed = false; break;
        case 'resumeShot':
          valid(shot.ms,'Reset the shot clock first.');
          shot.armed = true; shot.since = running ? at : null; break;
        default: throw new Error('Unknown clock action.');
      }
  }
  return next;
}
