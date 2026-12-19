import { BadRequestException, ConflictException } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { DB, LeagueGameLiveStates, LeagueGameTimeouts } from '../database/db';
import type { CommandDto } from './clock.dto';

type State = Selectable<LeagueGameLiveStates>;
type Timeout = Selectable<LeagueGameTimeouts>;
type Tx = Transaction<DB>;

export function scorerRequest(action: CommandDto['action']) {
  return action === 'requestTimeout' || action === 'withdrawTimeout';
}

// Read-only snapshots resolve natural expiry without a background writer. During
// replay use the command's event time, so an offline hold before zero still works.
export function timeoutStatus(row: Timeout, state: State, at: number) {
  if (row.status === 'pending' && (row.period !== state.period || state.finished_at ||
    row.scorer_claim_id !== state.scorer_claim_id || row.clock_epoch !== state.clock_epoch ||
    row.requested_by_user_id !== state.scorer_user_id || !state.scorer_user_id ||
    row.device_id !== state.scorer_device_id)) return 'cancelled';
  if (row.status === 'active' && (!state.timeout_ms || row.period !== state.period || state.finished_at ||
    (state.timeout_since && state.timeout_since.getTime() + state.timeout_ms <= at))) return 'completed';
  return row.status;
}

async function setStatus(tx: Tx, id: string, status: 'cancelled' | 'completed' | 'active') {
  await tx.updateTable('league.game_timeouts').set({ status, updated_at: new Date() }).where('id', '=', id).execute();
}

// The caller holds the game lock. Only a pending request or a live countdown
// reserves the single open slot. Settle expired timers before reusing it.
async function openTimeout(tx: Tx, state: State, at: number) {
  const row = await tx.selectFrom('league.game_timeouts').selectAll()
    .where('game_id', '=', state.game_id).where('status', 'in', ['pending', 'active']).executeTakeFirst();
  if (!row) return;
  const status = timeoutStatus(row, state, at);
  if (status === 'completed' || status === 'cancelled') {
    await setStatus(tx, row.id, status);
    return;
  }
  return row;
}

export async function changeTimeoutClaim(tx: Tx, state: State, firstClockClaim = false) {
  const pending = await tx.selectFrom('league.game_timeouts').selectAll()
    .where('game_id', '=', state.game_id).where('status', '=', 'pending').executeTakeFirst();
  if (!pending) return;
  if (firstClockClaim && timeoutStatus(pending, state, Date.now()) === 'pending') {
    // A scorer can ask before a clock operator has joined the game.
    await tx.updateTable('league.game_timeouts').set({ clock_epoch: state.clock_epoch + 1 })
      .where('id', '=', pending.id).execute();
  } else await setStatus(tx, pending.id, 'cancelled');
}

export async function endPeriodTimeout(tx: Tx, state: State) {
  if (state.timing_mode === 'stats') return;
  const open = await openTimeout(tx, state, Date.now());
  if (open) throw new ConflictException('Resolve the team timeout before ending this period.');
}

export function checkTimeoutCommand(state: State, dto: CommandDto, teams: (string | null)[]) {
  const create = dto.action === 'chargeTimeout' || dto.action === 'requestTimeout';
  const respond = dto.action === 'withdrawTimeout' || dto.action === 'confirmTimeout' || dto.action === 'declineTimeout';
  if (create || respond) {
    if (!dto.period || dto.ms != null || (create ? !dto.seasonTeamId || dto.timeoutId != null : !dto.timeoutId || dto.seasonTeamId != null))
      throw new BadRequestException('Choose a team or a pending timeout in the current period.');
    if (dto.period !== state.period) throw new ConflictException('The period changed. Review the timeout.');
    if (create && !teams.includes(dto.seasonTeamId!)) throw new BadRequestException('Choose a team from this game.');
    if (create || dto.action === 'withdrawTimeout') {
      if (dto.scorerClaimId !== state.scorer_claim_id) throw new ConflictException('Scoring control changed. Review the timeout.');
    } else if (dto.scorerClaimId != null) throw new BadRequestException('Confirm only the requested timeout.');
  } else if (dto.timeoutId != null || dto.seasonTeamId != null || dto.period != null || dto.scorerClaimId != null) {
    throw new BadRequestException('Unexpected timeout details.');
  }
}

export async function applyTimeout(
  tx: Tx, state: State, dto: CommandDto, at: number, gameMs: number, payload: string,
) {
  const action = dto.action;
  const create = action === 'chargeTimeout' || action === 'requestTimeout';
  const respond = action === 'confirmTimeout' || action === 'withdrawTimeout' || action === 'declineTimeout';
  // Plain clock operations never authorize or manufacture a team charge.
  if (!create && !respond && state.timeout_ms === null) return;
  let row = await openTimeout(tx, state, at);
  if (create) {
    if (row) throw new ConflictException('A team timeout is already pending or active.');
    const event = await tx.selectFrom('league.game_events').select('id').where('id', '=', dto.commandId).executeTakeFirst();
    if (event) throw new ConflictException('This timeout ID was already used.');
    row = await tx.insertInto('league.game_timeouts').values({
      id: dto.commandId, game_id: state.game_id, season_team_id: dto.seasonTeamId!,
      period: state.period, requested_by_user_id: state.scorer_user_id, device_id: dto.deviceId,
      scorer_claim_id: state.scorer_claim_id, clock_epoch: state.clock_epoch,
      status: action === 'requestTimeout' ? 'pending' : 'active',
      requested_at: new Date(at), request_payload: payload,
    }).onConflict((oc) => oc.doNothing()).returningAll().executeTakeFirst();
    if (!row) throw new ConflictException('This timeout ID was already used.');
    if (action === 'requestTimeout') return;
  } else if (respond) {
    if (!row || row.status !== 'pending' || row.id !== dto.timeoutId)
      throw new ConflictException('This timeout request is no longer pending.');
    if (action !== 'confirmTimeout') return setStatus(tx, row.id, 'cancelled');
    await setStatus(tx, row.id, 'active');
  } else {
    if (row?.status === 'active' && action === 'cancelTimeout') await setStatus(tx, row.id, 'completed');
    return;
  }

  // Preserve the scorer's attribution. The timekeeper only accepts the exact
  // request, and cannot change the team or record a play on their own.
  const { sequence } = await tx.selectFrom('league.game_events')
    .select(sql<number>`coalesce(max(sequence), 0) + 1`.as('sequence'))
    .where('game_id', '=', state.game_id).executeTakeFirstOrThrow();
  const charge = await tx.insertInto('league.game_events').values({
    id: row.id, game_id: row.game_id, sequence, kind: 'timeout', season_team_id: row.season_team_id,
    period: row.period, clock_ms: gameMs, recorded_by_user_id: row.requested_by_user_id,
    device_id: row.device_id, client_recorded_at: row.requested_at,
  }).onConflict((oc) => oc.column('id').doNothing()).returning('id').executeTakeFirst();
  if (!charge) throw new ConflictException('This timeout ID was already used.');
}
