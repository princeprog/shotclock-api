import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Kysely, type Transaction, type UpdateObject } from 'kysely';
import { DatabaseService } from '../database/database.service';
import type { DB } from '../database/db';
import { ensureNotArchived } from '../common/request-scope';
import { LeagueService } from './league.service';
import { liveSnapshot } from './live-snapshot';
import { bestPlayer } from './best-player';
import type { LiveClockDto, LiveCorrectionDto, LiveParticipationDto, LiveEventDto, LiveStartDto, ShotClockCommandDto, TableMode } from './league.dto';

type Database = Kysely<DB> | Transaction<DB>;
export const SCORER_MOVED = 'This game is being scored on another device.';
const PLAYER_KINDS = ['points', 'rebound', 'assist', 'steal', 'block', 'turnover', 'foul'] as const;
// A player's fifth personal foul disqualifies them, so no later play can be recorded for them.
const FOUL_LIMIT = 5;

// Live scoring: one device holds a live game and records plays as events. Score, fouls and player lines are always
// derived from the events that were not undone, and finishing writes the result and player stats like a manual score.
@Injectable()
export class LiveService {
  constructor(private readonly database: DatabaseService, private readonly league: LeagueService) {}
  private get db() { return this.database.db; }

  // The organization owner or a scorekeeper of the game's league may score it.
  private async access(user: string, gameId: string, db: Database, lock = false) {
    let query = db.selectFrom('league.games as g').innerJoin('league.seasons as s', 's.id', 'g.season_id').innerJoin('league.leagues as l', 'l.id', 's.league_id')
      .innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
      .leftJoin('league.league_members as m', (join) => join.onRef('m.league_id', '=', 'l.id').on('m.user_id', '=', user))
      .selectAll('g').select(['s.status as season_status', 's.archived_at as season_archived_at', 'l.archived_at as league_archived_at', 'o.archived_at as organization_archived_at',
        'o.owner_user_id', 'm.id as member_id', 'l.period_count', 'l.period_minutes', 'l.overtime_minutes', 'l.bonus_fouls'])
      .where('g.id', '=', gameId);
    if (lock) query = query.forUpdate('g');
    const game = await query.executeTakeFirst();
    if (!game || (game.owner_user_id !== user && !game.member_id)) throw new NotFoundException();
    ensureNotArchived(game.season_archived_at, game.league_archived_at, game.organization_archived_at);
    return game;
  }
  private async writable(user: string, gameId: string, tx: Transaction<DB>) {
    const game = await this.access(user, gameId, tx, true);
    if (game.season_status !== 'active') throw new BadRequestException('Start the season before scoring games');
    return game;
  }
  private async liveState(tx: Transaction<DB>, gameId: string, deviceId: string) {
    const state = await tx.selectFrom('league.game_live_states').selectAll().where('game_id', '=', gameId).executeTakeFirst();
    if (!state || state.finished_at) throw new BadRequestException('This game is not live');
    if (state.scorer_device_id !== deviceId) throw new ConflictException(SCORER_MOVED);
    return state;
  }
  private async shotState(tx: Transaction<DB>, gameId: string) {
    return tx.selectFrom('league.game_shot_clocks').selectAll().where('game_id', '=', gameId).executeTakeFirst();
  }
  // Solo tables keep both clocks on the scoring device; split tables hand them to the clock operator's device.
  private checkClock(state: { table_mode: string; clock_epoch: number; clock_device_id: string | null; clock_user_id: string | null; scorer_device_id: string | null; scorer_user_id: string | null },
    deviceId: string, user: string, epoch?: number) {
    const holder = state.table_mode === 'split' ? state.clock_device_id === deviceId && state.clock_user_id === user : state.scorer_device_id === deviceId && state.scorer_user_id === user;
    if (!holder) throw new ConflictException('Another device runs the clocks.');
    if (epoch !== state.clock_epoch) throw new ConflictException('Clock control changed. Refresh and discard stale queued changes.');
  }
  private async openState(tx: Transaction<DB>, gameId: string) {
    const state = await tx.selectFrom('league.game_live_states').selectAll().where('game_id', '=', gameId).executeTakeFirst();
    if (!state || state.finished_at) throw new BadRequestException('This game is not live');
    return state;
  }
  private eventTime(value: string) {
    const at = new Date(value).getTime();
    if (!Number.isFinite(at)) throw new BadRequestException('Invalid event time');
    return Math.min(at, Date.now());
  }
  // Every change bumps the version and tells listening API instances, after commit, that the game changed.
  private async bump(tx: Transaction<DB>, gameId: string, values: UpdateObject<DB, 'league.game_live_states'> = {}) {
    await tx.updateTable('league.game_live_states').set({ ...values, version: sql`version + 1`, updated_at: new Date() }).where('game_id', '=', gameId).execute();
    await sql`select pg_notify('game_live', ${gameId})`.execute(tx);
  }
  private periodLength(state: { period_count: number; period_minutes: number; overtime_minutes: number }, period: number) {
    return (period > state.period_count ? state.overtime_minutes : state.period_minutes) * 60_000;
  }

  snapshot(gameId: string, db: Database = this.db, includeScorer = true) { return liveSnapshot(db, gameId, includeScorer); }

  async get(user: string, gameId: string) {
    await this.access(user, gameId, this.db);
    return this.snapshot(gameId);
  }

  async start(user: string, gameId: string, dto: LiveStartDto) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    const existing = await tx.selectFrom('league.game_live_states').select(['scorer_device_id', 'finished_at']).where('game_id', '=', gameId).executeTakeFirst();
    if (game.status === 'live' && existing?.scorer_device_id === dto.deviceId) return;
    if (game.status !== 'scheduled') throw new ConflictException(game.status === 'live' ? SCORER_MOVED : 'This game already has a final score');
    if (!game.home_season_team_id || !game.away_season_team_id) throw new BadRequestException('Both teams must be known before the game starts');
    await tx.insertInto('league.game_live_states').values({ game_id: gameId, period: 1, period_count: dto.periodCount, period_minutes: dto.periodMinutes, overtime_minutes: dto.overtimeMinutes,
      bonus_fouls: dto.bonusFouls, clock_remaining_ms: dto.periodMinutes * 60_000, scorer_user_id: user, scorer_device_id: dto.deviceId, started_by_user_id: user,
      table_mode: dto.tableMode ?? 'solo', scorer_seen_at: new Date() }).execute();
    if (dto.shotClockEnabled) await tx.insertInto('league.game_shot_clocks').values({ game_id: gameId, full_seconds: dto.shotClockFullSeconds ?? 24,
      short_seconds: dto.shotClockShortSeconds ?? 14, remaining_ms: (dto.shotClockFullSeconds ?? 24) * 1000 }).execute();
    await tx.updateTable('league.games').set({ status: 'live', updated_at: new Date() }).where('id', '=', gameId).execute();
    await sql`select pg_notify('game_live', ${gameId})`.execute(tx);
  }); return this.snapshot(gameId); }

  // Another device takes over scoring; the previous device can no longer record plays. In a solo table the clocks move
  // with scoring, and in a split table a clock operator that takes over scoring gives up the clocks.
  async claim(user: string, gameId: string, deviceId: string) { await this.db.transaction().execute(async (tx) => {
    await this.writable(user, gameId, tx);
    const state = await this.openState(tx, gameId);
    const moved = state.scorer_device_id !== deviceId || state.scorer_user_id !== user;
    const clearClock = state.table_mode === 'split' && state.clock_device_id === deviceId;
    await this.bump(tx, gameId, { scorer_device_id: deviceId, scorer_user_id: user, scorer_seen_at: new Date(),
      ...(moved && (state.table_mode === 'solo' || clearClock) ? { clock_epoch: sql`clock_epoch + 1` } : {}),
      ...(clearClock ? { clock_device_id: null, clock_user_id: null, clock_seen_at: null } : {}) });
  }); return this.snapshot(gameId); }

  // The scorer chooses who runs the clocks. Switching always clears the clock operator and invalidates queued clock changes.
  async table(user: string, gameId: string, deviceId: string, mode: TableMode) { await this.db.transaction().execute(async (tx) => {
    await this.writable(user, gameId, tx);
    const state = await this.liveState(tx, gameId, deviceId);
    if (state.scorer_user_id !== user) throw new ConflictException(SCORER_MOVED);
    if (state.table_mode !== mode) await this.bump(tx, gameId, { table_mode: mode, clock_device_id: null, clock_user_id: null, clock_seen_at: null, clock_epoch: sql`clock_epoch + 1` });
  }); return this.snapshot(gameId); }

  // A second device takes the clocks of a split table. The scoring device keeps scoring and cannot hold both roles.
  async clockClaim(user: string, gameId: string, deviceId: string) { await this.db.transaction().execute(async (tx) => {
    await this.writable(user, gameId, tx);
    const state = await this.openState(tx, gameId);
    if (state.table_mode !== 'split') throw new BadRequestException('This game does not use a clock operator');
    if (state.scorer_device_id === deviceId) throw new ConflictException('The scoring device cannot also run the clocks in a two-person table.');
    if (state.clock_device_id !== deviceId || state.clock_user_id !== user)
      await this.bump(tx, gameId, { clock_device_id: deviceId, clock_user_id: user, clock_seen_at: new Date(), clock_epoch: sql`clock_epoch + 1` });
  }); return this.snapshot(gameId); }

  // Each role device reports in every few seconds so the other device can show whether it is still connected.
  async heartbeat(user: string, gameId: string, deviceId: string) {
    await this.access(user, gameId, this.db);
    const state = await this.db.selectFrom('league.game_live_states').select(['finished_at', 'table_mode', 'scorer_device_id', 'scorer_user_id', 'clock_device_id', 'clock_user_id'])
      .where('game_id', '=', gameId).executeTakeFirst();
    if (!state || state.finished_at) throw new BadRequestException('This game is not live');
    const column = state.scorer_device_id === deviceId && state.scorer_user_id === user ? 'scorer_seen_at'
      : state.table_mode === 'split' && state.clock_device_id === deviceId && state.clock_user_id === user ? 'clock_seen_at' : null;
    if (!column) throw new ConflictException('This device does not hold a live role.');
    await this.db.updateTable('league.game_live_states').set({ [column]: new Date() }).where('game_id', '=', gameId).execute();
    return { ok: true };
  }

  // Plays carry IDs made on the device, so a batch sent again after a lost response is not counted twice.
  async record(user: string, gameId: string, deviceId: string, events: LiveEventDto[]) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    await this.liveState(tx, gameId, deviceId);
    const sides = [game.home_season_team_id, game.away_season_team_id];
    const rosters = await tx.selectFrom('league.rosters').select(['id', 'season_team_id']).where('season_team_id', 'in', sides.filter((id): id is string => !!id)).execute();
    const rosterTeam = new Map(rosters.map((roster) => [roster.id, roster.season_team_id]));
    const dnp = new Set((await tx.selectFrom('league.game_participation').select('roster_id').where('game_id', '=', gameId).where('status', '=', 'dnp').execute()).map((row) => row.roster_id));
    const known = new Set((await tx.selectFrom('league.game_events').select('id').where('id', 'in', events.map((event) => event.id)).execute()).map((row) => row.id));
    let sequence = (await tx.selectFrom('league.game_events').select(sql<number>`coalesce(max(sequence), 0)`.as('last')).where('game_id', '=', gameId).executeTakeFirstOrThrow()).last;
    const fouls = new Map((await tx.selectFrom('league.game_events').select(['roster_id', sql<number>`count(*)::int`.as('count')]).where('game_id', '=', gameId)
      .where('kind', '=', 'foul').where('voided_at', 'is', null).where('roster_id', 'is not', null).groupBy('roster_id').execute()).map((row) => [row.roster_id!, row.count]));
    for (const event of events) {
      if (known.has(event.id)) continue;
      if (!sides.includes(event.seasonTeamId)) throw new BadRequestException('A play must belong to one of the two teams');
      const playerKind = (PLAYER_KINDS as readonly string[]).includes(event.kind);
      if (playerKind && rosterTeam.get(event.rosterId ?? '') !== event.seasonTeamId) throw new BadRequestException('Choose a player from that team’s roster');
      if (!playerKind && event.rosterId) throw new BadRequestException('A timeout belongs to the team, not a player');
      if ((event.kind === 'points') !== (event.points !== undefined && event.points !== null)) throw new BadRequestException('Points must be 1, 2 or 3 for a scoring play');
      if (playerKind) {
        if (dnp.has(event.rosterId!)) throw new BadRequestException('Mark this player as played before recording statistics.');
        await this.markPlayed(tx, gameId, event.rosterId!, user);
        const count = fouls.get(event.rosterId!) ?? 0;
        if (count >= FOUL_LIMIT) throw new BadRequestException('This player has fouled out, so no more plays can be recorded for them');
        if (event.kind === 'foul') fouls.set(event.rosterId!, count + 1);
      }
      sequence += 1;
      await tx.insertInto('league.game_events').values({ id: event.id, game_id: gameId, sequence, kind: event.kind, points: event.kind === 'points' ? event.points! : null, season_team_id: event.seasonTeamId,
        roster_id: playerKind ? event.rosterId! : null, period: event.period, clock_ms: event.clockMs ?? null, recorded_by_user_id: user, device_id: deviceId, client_recorded_at: new Date(event.recordedAt) }).execute();
    }
    await this.bump(tx, gameId);
  }); return this.snapshot(gameId); }

  async undo(user: string, gameId: string, deviceId: string, eventId: string) { await this.db.transaction().execute(async (tx) => {
    await this.writable(user, gameId, tx);
    await this.liveState(tx, gameId, deviceId);
    const event = await tx.selectFrom('league.game_events').select(['id', 'kind', 'voided_at']).where('id', '=', eventId).where('game_id', '=', gameId).executeTakeFirst();
    if (!event) throw new NotFoundException();
    if (event.kind === 'period_end') throw new BadRequestException('A period change cannot be undone');
    if (!event.voided_at) await tx.updateTable('league.game_events').set({ voided_at: new Date(), voided_by_user_id: user }).where('id', '=', eventId).execute();
    await this.bump(tx, gameId);
  }); return this.snapshot(gameId); }

  private async markPlayed(tx: Transaction<DB>, gameId: string, rosterId: string, user: string) {
    await tx.insertInto('league.game_participation').values({ game_id: gameId, roster_id: rosterId, status: 'played', updated_by_user_id: user })
      .onConflict((c) => c.columns(['game_id', 'roster_id']).doUpdateSet({ status: 'played', updated_by_user_id: user, updated_at: new Date() })).execute();
  }

  async participation(user: string, gameId: string, dto: LiveParticipationDto) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    const state = await this.liveState(tx, gameId, dto.deviceId);
    if (state.scorer_user_id !== user) throw new ConflictException(SCORER_MOVED);
    const roster = await tx.selectFrom('league.rosters').select('season_team_id').where('id', '=', dto.rosterId).executeTakeFirst();
    if (!roster || ![game.home_season_team_id, game.away_season_team_id].includes(roster.season_team_id)) throw new BadRequestException('Choose a player from this game.');
    if (dto.status !== 'played') {
      const play = await tx.selectFrom('league.game_events').select('id').where('game_id', '=', gameId).where('roster_id', '=', dto.rosterId).where('voided_at', 'is', null).executeTakeFirst();
      if (play) throw new BadRequestException('Correct or undo this player\'s statistics before changing participation.');
    }
    if (dto.status === 'unmarked') await tx.deleteFrom('league.game_participation').where('game_id', '=', gameId).where('roster_id', '=', dto.rosterId).execute();
    else await tx.insertInto('league.game_participation').values({ game_id: gameId, roster_id: dto.rosterId, status: dto.status, updated_by_user_id: user })
      .onConflict((c) => c.columns(['game_id', 'roster_id']).doUpdateSet({ status: dto.status, updated_by_user_id: user, updated_at: new Date() })).execute();
    await this.bump(tx, gameId);
  }); return this.snapshot(gameId); }

  async correct(user: string, gameId: string, eventId: string, dto: LiveCorrectionDto) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    const state = await this.liveState(tx, gameId, dto.deviceId);
    if (state.scorer_user_id !== user) throw new ConflictException(SCORER_MOVED);
    const original = await tx.selectFrom('league.game_events').selectAll().where('id', '=', eventId).where('game_id', '=', gameId).executeTakeFirst();
    if (!original) throw new NotFoundException();
    const event = dto.event;
    if (event.id !== eventId) throw new BadRequestException('The play ID cannot change.');
    const after = { kind: event.kind, points: event.points ?? null, seasonTeamId: event.seasonTeamId, rosterId: event.rosterId ?? null, period: event.period, clockMs: event.clockMs ?? null };
    const reason = dto.reason?.trim() || null;
    const duplicate = await tx.selectFrom('league.game_event_corrections').selectAll().where('id', '=', dto.commandId).executeTakeFirst();
    if (duplicate) {
      const saved = duplicate.after_value as typeof after;
      if (duplicate.event_id !== eventId || duplicate.corrected_by_user_id !== user || duplicate.revision !== dto.expectedRevision + 1 || duplicate.reason !== reason ||
        Object.keys(after).some((key) => saved[key as keyof typeof after] !== after[key as keyof typeof after])) throw new ConflictException('Correction ID already used.');
      return;
    }
    if (original.voided_at || original.kind === 'period_end') throw new ConflictException('This play cannot be corrected.');
    if (original.revision !== dto.expectedRevision) throw new ConflictException('This play changed. Refresh its history before correcting it.');
    if (![game.home_season_team_id, game.away_season_team_id].includes(event.seasonTeamId)) throw new BadRequestException('Choose a team from this game.');
    if (event.period > state.period || (event.clockMs ?? 0) > this.periodLength(state, event.period)) throw new BadRequestException('Choose a valid period and time remaining.');
    if ((event.kind === 'points') !== (event.points !== undefined && event.points !== null)) throw new BadRequestException('Only a scoring play has points.');
    if (event.kind === 'timeout') {
      if (event.rosterId) throw new BadRequestException('A timeout belongs to the team.');
    } else {
      const roster = event.rosterId && await tx.selectFrom('league.rosters').select('season_team_id').where('id', '=', event.rosterId).executeTakeFirst();
      if (!roster || roster.season_team_id !== event.seasonTeamId) throw new BadRequestException('Choose a player from that team.');
      const participation = await tx.selectFrom('league.game_participation').select('status').where('game_id', '=', gameId).where('roster_id', '=', event.rosterId!).executeTakeFirst();
      if (participation?.status === 'dnp') throw new BadRequestException('Mark this player as played before recording statistics.');
      if (event.kind === 'foul') {
        const fouls = await tx.selectFrom('league.game_events').select(sql<number>`count(*)::int`.as('count')).where('game_id', '=', gameId)
          .where('id', '!=', eventId).where('roster_id', '=', event.rosterId!).where('kind', '=', 'foul').where('voided_at', 'is', null).executeTakeFirstOrThrow();
        if (fouls.count >= FOUL_LIMIT) throw new BadRequestException('This player already has five fouls.');
      }
      await this.markPlayed(tx, gameId, event.rosterId!, user);
    }
    const before = { kind: original.kind, points: original.points, seasonTeamId: original.season_team_id, rosterId: original.roster_id, period: original.period, clockMs: original.clock_ms };
    await tx.insertInto('league.game_event_corrections').values({ id: dto.commandId, event_id: eventId, revision: original.revision + 1, before_value: before,
      after_value: after, reason, corrected_by_user_id: user }).execute();
    await tx.updateTable('league.game_events').set({ kind: after.kind, points: after.points, season_team_id: after.seasonTeamId, roster_id: after.rosterId,
      period: after.period, clock_ms: after.clockMs, revision: original.revision + 1 }).where('id', '=', eventId).execute();
    await this.bump(tx, gameId);
  }); return this.snapshot(gameId); }

  async history(user: string, gameId: string) {
    await this.access(user, gameId, this.db);
    const [events, corrections] = await Promise.all([
      this.db.selectFrom('league.game_events as e').leftJoin('league.rosters as r', 'r.id', 'e.roster_id').leftJoin('league.players as p', 'p.id', 'r.player_id')
        .selectAll('e').select(['p.first_name', 'p.last_name']).where('e.game_id', '=', gameId).orderBy('e.sequence', 'desc').execute(),
      this.db.selectFrom('league.game_event_corrections as c').innerJoin('league.game_events as e', 'e.id', 'c.event_id').leftJoin('auth.users as u', 'u.id', 'c.corrected_by_user_id')
        .selectAll('c').select('u.name').where('e.game_id', '=', gameId).orderBy('c.revision').execute(),
    ]);
    return events.map((event) => ({ id: event.id, sequence: event.sequence, revision: event.revision, kind: event.kind, points: event.points,
      seasonTeamId: event.season_team_id, rosterId: event.roster_id, player: event.first_name ? `${event.first_name} ${event.last_name}` : null,
      period: event.period, clockMs: event.clock_ms, voided: !!event.voided_at,
      corrections: corrections.filter((c) => c.event_id === event.id).map((c) => ({ id: c.id, revision: c.revision, before: c.before_value, after: c.after_value,
        reason: c.reason, by: c.name?.trim() || 'Scorekeeper', at: c.corrected_at })),
    }));
  }

  // The clock holder's reading at the given moment is stored as the official time. Changes must arrive in order, and
  // stopping the game clock also freezes the shot clock at that moment, replaying shot-clock history if needed.
  async clock(user: string, gameId: string, dto: LiveClockDto) { await this.db.transaction().execute(async (tx) => {
    await this.writable(user, gameId, tx);
    const state = await this.openState(tx, gameId);
    this.checkClock(state, dto.deviceId, user, dto.epoch);
    const shot = await this.shotState(tx, gameId);
    const at = this.eventTime(dto.at);
    const remainingMs = Math.min(dto.remainingMs, this.periodLength(state, state.period));
    if (state.clock_changed_at && at <= new Date(state.clock_changed_at).getTime()) {
      const expectedRunning = dto.running && remainingMs > 0;
      if (at === new Date(state.clock_changed_at).getTime() && state.clock_remaining_ms === remainingMs &&
        !!state.clock_running_since === expectedRunning && (!expectedRunning || new Date(state.clock_running_since!).getTime() === at)) return;
      throw new ConflictException('This clock change is older than the current state.');
    }
    let retroactive = false;
    if (shot && (!dto.running || dto.remainingMs === 0)) {
      retroactive = !!shot.last_shot_at && at < new Date(shot.last_shot_at).getTime();
      const historical = retroactive ? await tx.selectFrom('league.game_shot_clock_history').selectAll().where('game_id', '=', gameId)
        .where('period', '=', state.period).where('at', '<=', new Date(at)).orderBy('at', 'desc').orderBy('id', 'desc').executeTakeFirst() : undefined;
      const base = retroactive ? historical ?? { remaining_ms: shot.full_seconds * 1000, running_since: null, visible: true } : shot;
      const end = state.clock_running_since ? Math.min(at, new Date(state.clock_running_since).getTime() + state.clock_remaining_ms) : at;
      const elapsed = base.running_since ? Math.max(0, end - new Date(base.running_since).getTime()) : 0;
      const remaining = Math.max(0, base.remaining_ms - elapsed);
      if (retroactive) await tx.deleteFrom('league.game_shot_clock_history').where('game_id', '=', gameId).where('period', '=', state.period).where('at', '>', new Date(at)).execute();
      await tx.insertInto('league.game_shot_clock_history').values({ game_id: gameId, period: state.period, at: new Date(at), remaining_ms: remaining, running_since: null, visible: base.visible }).execute();
      await tx.updateTable('league.game_shot_clocks').set({ remaining_ms: remaining, running_since: null, visible: base.visible, last_shot_at: new Date(at) }).where('game_id', '=', gameId).execute();
    }
    await this.bump(tx, gameId, { clock_remaining_ms: remainingMs, clock_running_since: dto.running && remainingMs > 0 ? new Date(at) : null, clock_changed_at: new Date(at),
      ...(retroactive ? { clock_epoch: sql`clock_epoch + 1` } : {}) });
  }); return this.snapshot(gameId); }

  async shotClock(user: string, gameId: string, dto: ShotClockCommandDto) { await this.db.transaction().execute(async (tx) => {
    await this.writable(user, gameId, tx);
    const state = await this.openState(tx, gameId);
    const shot = await this.shotState(tx, gameId);
    if (!shot) throw new BadRequestException('The shot clock is not enabled for a live game');
    this.checkClock(state, dto.deviceId, user, dto.epoch);
    const duplicate = await tx.selectFrom('league.game_shot_clock_commands').selectAll().where('id', '=', dto.commandId).executeTakeFirst();
    if (duplicate) {
      if (duplicate.game_id !== gameId || duplicate.device_id !== dto.deviceId || duplicate.epoch !== dto.epoch) throw new ConflictException('Command ID already used.');
      return;
    }
    const at = this.eventTime(dto.at);
    if (shot.last_shot_at && at <= new Date(shot.last_shot_at).getTime()) throw new ConflictException('This shot-clock change is older than the current state.');
    if (dto.running && (!state.clock_running_since || at < new Date(state.clock_running_since).getTime() ||
      at >= new Date(state.clock_running_since).getTime() + state.clock_remaining_ms)) throw new BadRequestException('Start the game clock before the shot clock.');
    const inserted = await tx.insertInto('league.game_shot_clock_commands').values({ id: dto.commandId, game_id: gameId, device_id: dto.deviceId, epoch: dto.epoch })
      .onConflict((conflict) => conflict.column('id').doNothing()).returning('id').executeTakeFirst();
    if (!inserted) throw new ConflictException('Command ID already used.');
    await tx.insertInto('league.game_shot_clock_history').values({ game_id: gameId, period: state.period, at: new Date(at), remaining_ms: dto.remainingMs, running_since: dto.running && dto.remainingMs > 0 ? new Date(at) : null, visible: dto.visible }).execute();
    await tx.updateTable('league.game_shot_clocks').set({ remaining_ms: dto.remainingMs, running_since: dto.running && dto.remainingMs > 0 ? new Date(at) : null,
      visible: dto.visible, last_shot_at: new Date(at) }).where('game_id', '=', gameId).execute();
    await this.bump(tx, gameId);
  }); return this.snapshot(gameId); }

  // Regulation periods follow each other; after the last one, another period is overtime and only allowed when tied.
  async nextPeriod(user: string, gameId: string, deviceId: string) { await this.db.transaction().execute(async (tx) => {
    await this.writable(user, gameId, tx);
    const state = await this.liveState(tx, gameId, deviceId);
    const shot = await this.shotState(tx, gameId);
    if (state.clock_running_since) throw new BadRequestException('Stop the clock before ending the period');
    if (state.period >= 20) throw new BadRequestException('A game cannot have more periods');
    if (state.period >= state.period_count) {
      const current = await this.snapshot(gameId, tx);
      if (current.home.score !== current.away.score) throw new BadRequestException('Overtime is only played when the score is tied');
    }
    const last = (await tx.selectFrom('league.game_events').select(sql<number>`coalesce(max(sequence), 0)`.as('last')).where('game_id', '=', gameId).executeTakeFirstOrThrow()).last;
    await tx.insertInto('league.game_events').values({ id: sql<string>`gen_random_uuid()`, game_id: gameId, sequence: last + 1, kind: 'period_end', period: state.period, clock_ms: state.clock_remaining_ms, recorded_by_user_id: user, device_id: deviceId }).execute();
    if (shot) await tx.updateTable('league.game_shot_clocks').set({ remaining_ms: shot.full_seconds * 1000, running_since: null, last_shot_at: new Date() }).where('game_id', '=', gameId).execute();
    await this.bump(tx, gameId, { period: state.period + 1, clock_remaining_ms: this.periodLength(state, state.period + 1), clock_running_since: null,
      clock_changed_at: new Date(), clock_epoch: sql`clock_epoch + 1` });
  }); return this.snapshot(gameId); }

  // Finishing writes the final score through the normal result path, so standings and brackets update as usual,
  // and replaces the game's player stats with the totals of its plays, flagging the winning team's best player.
  async finish(user: string, gameId: string, deviceId: string) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    const state = await this.liveState(tx, gameId, deviceId);
    const shot = await this.shotState(tx, gameId);
    if (state.period < state.period_count) throw new BadRequestException('Play every regulation period before finishing the game');
    if (state.clock_running_since) throw new BadRequestException('Stop the clock before finishing the game');
    const current = await this.snapshot(gameId, tx);
    if (current.home.score === current.away.score) throw new BadRequestException('The score is tied. Start overtime to decide the game.');
    await tx.deleteFrom('league.player_game_stats').where('game_id', '=', gameId).execute();
    const lines = [...current.home.players, ...current.away.players].filter((line) => line.participation === 'played');
    const best = bestPlayer((current.home.score > current.away.score ? current.home : current.away).players);
    if (lines.length) await tx.insertInto('league.player_game_stats').values(lines.map((line) => ({ game_id: gameId, roster_id: line.rosterId, points: line.points, rebounds: line.rebounds,
      assists: line.assists, steals: line.steals, blocks: line.blocks, turnovers: line.turnovers, fouls: line.fouls, best_player: line.rosterId === best?.rosterId }))).execute();
    const { period_count: _a, period_minutes: _b, overtime_minutes: _c, bonus_fouls: _d, season_status: _e, season_archived_at: _f, league_archived_at: _g, organization_archived_at: _h, owner_user_id: _i, member_id: _j, ...row } = game;
    await this.league.recordGameResult(tx, game.season_id, row, { homeScore: current.home.score, awayScore: current.away.score });
    if (shot) await tx.updateTable('league.game_shot_clocks').set({ running_since: null }).where('game_id', '=', gameId).execute();
    await this.bump(tx, gameId, { finished_at: new Date(), clock_running_since: null, clock_epoch: sql`clock_epoch + 1` });
  }); return this.snapshot(gameId); }

  // Only the owner reopens a finished live game, and only while nothing after it depends on its result.
  async reopen(user: string, gameId: string) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    if (game.owner_user_id !== user) throw new NotFoundException();
    const state = await tx.selectFrom('league.game_live_states').select('finished_at').where('game_id', '=', gameId).executeTakeFirst();
    if (game.status !== 'completed' || !state?.finished_at) throw new BadRequestException('Only finished live games can be reopened');
    if (game.stage === 'preliminary') {
      const filled = await tx.selectFrom('league.games').select('id').where('season_id', '=', game.season_id).where('division_id', '=', game.division_id).where('stage', 'in', ['quarterfinal', 'semifinal']).where('home_season_team_id', 'is not', null).executeTakeFirst();
      if (filled) throw new BadRequestException('The playoff pairings are already set from these standings, so this game cannot be reopened');
    }
    if (game.stage === 'quarterfinal' || game.stage === 'semifinal') {
      const next = await tx.selectFrom('league.games').select('status').where((eb) => eb.or([eb('home_source_game_id', '=', gameId), eb('away_source_game_id', '=', gameId)])).execute();
      if (next.some((item) => item.status !== 'scheduled')) throw new BadRequestException(`The next playoff game has started, so this ${game.stage} cannot be reopened`);
    }
    await tx.updateTable('league.games').set({ status: 'live', home_score: null, away_score: null, forfeited_by_season_team_id: null, updated_at: new Date() }).where('id', '=', gameId).execute();
    await tx.deleteFrom('league.player_game_stats').where('game_id', '=', gameId).execute();
    const shot = await this.shotState(tx, gameId);
    if (shot) await tx.updateTable('league.game_shot_clocks').set({ running_since: null, last_shot_at: new Date() }).where('game_id', '=', gameId).execute();
    await this.bump(tx, gameId, { finished_at: null, clock_running_since: null, scorer_device_id: null, scorer_user_id: null, scorer_seen_at: null, table_mode: 'solo',
      clock_device_id: null, clock_user_id: null, clock_seen_at: null, clock_changed_at: new Date(), clock_epoch: sql`clock_epoch + 1` });
  }); return this.snapshot(gameId); }
}


