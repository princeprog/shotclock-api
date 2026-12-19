import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Selectable, Transaction } from 'kysely';
import type { DB, LeagueGameLiveStates } from '../database/db';
import type { ClaimDto, CommandDto, ControlDto, PeriodDto } from './clock.dto';
import { advance, reading, type Timers } from './timers';
import { applyTimeout, checkTimeoutCommand, scorerRequest } from './linked-timeouts';

type State = Selectable<LeagueGameLiveStates>;
type Tx = Transaction<DB>;
type Shot = Pick<Selectable<DB['league.game_shot_clocks']>, 'remaining_ms'|'running_since'|'visible'|'full_seconds'|'short_seconds'>;
export function timers(s: State, shot?: Shot): Timers {
  return {
    periodMs: (s.period > s.period_count ? s.overtime_minutes : s.period_minutes) * 60000,
    game: { ms:s.clock_remaining_ms, since:s.clock_running_since?.getTime() ?? null },
    shot: shot ? {ms:shot.remaining_ms, since:shot.running_since?.getTime() ?? null,
      full:shot.full_seconds*1000, short:shot.short_seconds*1000, visible:shot.visible, armed:s.shot_armed} : null,
    timeoutMs: s.timeout_seconds*1000,
    timeout: s.timeout_ms === null ? null : { ms:s.timeout_ms, since:s.timeout_since?.getTime() ?? null },
    possession: s.possession === 'home' || s.possession === 'away' ? s.possession : null,
  };
}

// Boards stop trusting a running clock soon after its operator goes quiet; a stopped clock can wait longer.
// The operator's console checks in every 2 s while a clock runs and every 5 s otherwise.
export const OPERATOR_SILENCE_MS = { running: 6000, stopped: 15000 };
export function operatorOffline(s: Pick<State,'timing_mode'|'clock_device_id'|'clock_seen_at'|'clock_running_since'|'timeout_since'>, now = Date.now()) {
  if (s.timing_mode === 'stats' || !s.clock_device_id) return false;
  const limit = s.clock_running_since || s.timeout_since ? OPERATOR_SILENCE_MS.running : OPERATOR_SILENCE_MS.stopped;
  return !s.clock_seen_at || now - s.clock_seen_at.getTime() > limit;
}

export function timingSnapshot(s: State & {operator_name:string|null}, shot: Shot|undefined, internal: boolean) {
  const state = timers(s,shot);
  const now = Date.now();
  const time = reading(state, now);
  const running = state.game.since !== null && time.game > 0;
  const operator = s.clock_user_id && s.clock_device_id ? { userId:s.clock_user_id,deviceId:s.clock_device_id,
    name:s.operator_name || 'Clock operator', seenAt:s.clock_seen_at } : null;
  return {
    timing: { ...state, operatorOffline:operatorOffline(s), serverNow:now, revision:s.clock_revision, epoch:s.clock_epoch,
      changedAt:s.clock_changed_at?.getTime() ?? 0, operator:internal ? operator : null },
    clock: { remainingMs:time.game, running, serverTime:new Date(now).toISOString() },
    shotClock: state.shot ? { remainingMs:time.shot, running:running && state.shot.since !== null && !!time.shot, visible:state.shot.visible } : null,
  };
}

export function checkPeriod(s: State, dto: PeriodDto) {
  if (s.timing_mode === 'stats') return;
  const now=Date.now();
  const value=reading(timers(s),now);
  if (s.clock_revision !== dto.revision) throw new ConflictException('Clock changed. Review the time again.');
  if (operatorOffline(s))
    throw new ConflictException('Clock operator is offline. Reconnect or take over the clock.');
  if (value.timeout || (s.clock_running_since && value.game)) throw new ConflictException('Stop the clocks and end any timeout first.');
  if (value.game && !dto.early) throw new ConflictException('Confirm the early end of this period.');
  return value;
}

export function control(s: State, user: string, dto: ControlDto, claim?: ClaimDto) {
  if(s.timing_mode==='stats') throw new ConflictException('Timing is disabled for this game.');
  if(dto.epoch !== s.clock_epoch) throw new ConflictException('Clock control changed. Refresh and review the clock.');
  if(s.clock_user_id === user && s.clock_device_id === dto.deviceId) return;
  if(claim && (!s.clock_device_id || claim.takeover)) return;
  throw new ConflictException('Claim clock control on this device first.');
}

export async function applyCommand(tx: Tx, s: State, user: string, dto: CommandDto, teams: (string | null)[]) {
  // Request and withdrawal belong to the scorer and never move the clock.
  const request = scorerRequest(dto.action);
  if (!request) control(s,user,dto);
  else if (s.timing_mode === 'stats' || dto.epoch !== s.clock_epoch)
    throw new ConflictException('Clock control changed. Review the timeout.');
  checkTimeoutCommand(s, dto, teams);
  const gameId=s.game_id;
  const fields = [dto.deviceId,dto.epoch,dto.revision,dto.at,dto.action,dto.ms];
  // Preserve the journal format for retries queued before the upgrade.
  const payload=JSON.stringify(dto.period ? [...fields,dto.period,dto.seasonTeamId,dto.timeoutId,dto.scorerClaimId] : fields);
  const prior=await tx.selectFrom('league.timing_commands').select(['payload','user_id'])
    .where('game_id','=',gameId).where('command_id','=',dto.commandId).executeTakeFirst();
  if(prior){
    if(prior.payload!==payload || prior.user_id!==user) throw new ConflictException('This command was already used.');
    return;
  }
  const withdraw = dto.action === 'withdrawTimeout';
  if(!withdraw && dto.revision!==s.clock_revision) throw new ConflictException('Clock changed on another tab. Review pending changes.');
  const now=Date.now();
  if(dto.at>now+2000 || (!withdraw && dto.at<(s.clock_changed_at?.getTime() ?? 0)-1000)) throw new ConflictException('Time is out of sync. Confirm the venue clock.');
  const at=Math.max(s.clock_changed_at?.getTime()??0,Math.min(dto.at,now));
  await tx.insertInto('league.timing_commands').values({game_id:gameId,command_id:dto.commandId,user_id:user,device_id:dto.deviceId,
    epoch:s.clock_epoch,revision:s.clock_revision+(request ? 0 : 1),payload}).execute();
  if (dto.action === 'requestTimeout' || dto.action === 'withdrawTimeout') {
    await applyTimeout(tx, s, dto, at, reading(timers(s), at).game, payload);
    return {};
  }
  const shot=s.timing_mode==='both' ? await tx.selectFrom('league.game_shot_clocks').selectAll().where('game_id','=',gameId).executeTakeFirstOrThrow() : undefined;
  let next: Timers;
  try { next=advance(timers(s,shot),dto.action,at,dto.ms); }
  catch(error){ throw new BadRequestException((error as Error).message); }
  await applyTimeout(tx, s, dto, at, next.game.ms, payload);
  const date=(ms?:number|null)=>ms==null ? null : new Date(ms);
  if(next.shot) await tx.updateTable('league.game_shot_clocks').set({remaining_ms:next.shot.ms,
    running_since:date(next.shot.since), visible:next.shot.visible,last_shot_at:new Date(at)}).where('game_id','=',gameId).execute();
  return { clock_remaining_ms:next.game.ms,clock_running_since:date(next.game.since),
    clock_revision:s.clock_revision+1, clock_changed_at:new Date(at),clock_seen_at:new Date(now),
    possession:next.possession, shot_armed:next.shot?.armed??true,
    timeout_ms:next.timeout?.ms??null,timeout_since:date(next.timeout?.since) };
}
