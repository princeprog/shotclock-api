import { permissionsFor, requireDuty, roleForGame, type Duty } from './official-access';
import { logGameActivity } from './organization-access';
import { scoreboard } from '../public/venue.service';
import { applyCommand, checkPeriod, control } from './clock-state';
import { changeTimeoutClaim, endPeriodTimeout, scorerRequest } from './linked-timeouts';
import type { ClaimDto, CommandDto, ControlDto, FinishDto, PeriodDto } from './clock.dto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Kysely, type Transaction, type UpdateObject } from 'kysely';
import { DatabaseService } from '../database/database.service';
import type { DB } from '../database/db';
import { ensureNotArchived } from '../common/request-scope';
import { LeagueService, requireActiveOrganization } from './league.service';
import { liveSnapshot } from './live-snapshot';
import { bestPlayer } from './best-player';
import type { LiveCancelDto, LiveCorrectionDto, LiveParticipationDto, LiveEventDto, LiveStartDto } from './league.dto';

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

  private async access(user: string, gameId: string, db: Database, lock = false) {
    let query = db.selectFrom('league.games as g').innerJoin('league.seasons as s', 's.id', 'g.season_id').innerJoin('league.leagues as l', 'l.id', 's.league_id')
      .innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
      .selectAll('g').select(['s.status as season_status', 's.archived_at as season_archived_at', 'l.archived_at as league_archived_at', 'o.archived_at as organization_archived_at',
        'o.owner_user_id', 'o.suspended_at', 'l.period_count', 'l.period_minutes', 'l.overtime_minutes', 'l.bonus_fouls'])
      .select(roleForGame(user, lock)).where('g.id', '=', gameId);
    if (lock) query = query.forUpdate('g').forShare('o');
    const found = await query.executeTakeFirst();
    if (!found?.role) throw new NotFoundException();
    const game = requireActiveOrganization(found);
    ensureNotArchived(game.season_archived_at, game.league_archived_at, game.organization_archived_at);
    return game;
  }
  private async writable(user: string, gameId: string, tx: Transaction<DB>, duty: Duty = 'score') {
    const game = await this.access(user, gameId, tx, true);
    requireDuty(game.role, duty);
    if (game.season_status !== 'active') throw new BadRequestException('Start the season before scoring games');
    return game;
  }
  private async liveState(tx: Transaction<DB>, gameId: string, deviceId: string, user: string) {
    const state = await this.openState(tx, gameId);
    if (state.scorer_device_id !== deviceId || state.scorer_user_id !== user) throw new ConflictException(SCORER_MOVED);
    return state;
  }
  private async openState(tx: Transaction<DB>, gameId: string) {
    const state = await tx.selectFrom('league.game_live_states').selectAll().where('game_id', '=', gameId).forUpdate().executeTakeFirst();
    if (!state || state.finished_at) throw new BadRequestException('This game is not live');
    return state;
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

  async authorize(user:string,gameId:string) {
    await this.access(user,gameId,this.db);
    return user;
  }

  async get(user: string, gameId: string) {
    const { role, forfeited_by_season_team_id: forfeitedBy } = await this.access(user, gameId, this.db);
    const permissions = permissionsFor(role);
    const snapshot = await this.snapshot(gameId);
    // A direct console visit can open a manual final. There are no individual
    // appearances or plays to infer from the two teams' registered rosters.
    if (permissions.score && snapshot.finalScore && !snapshot.live) {
      const forfeit = !forfeitedBy ? null : forfeitedBy === snapshot.home.seasonTeamId ? 'home' : 'away';
      return {
        ...snapshot, role, permissions, forfeit, bestPlayer: null, plays: [],
        home: { ...snapshot.home, score: snapshot.finalScore.home ?? snapshot.home.score, players: [] },
        away: { ...snapshot.away, score: snapshot.finalScore.away ?? snapshot.away.score, players: [] },
      };
    }
    if (permissions.score) return { ...snapshot, role, permissions };
    // Allowlist the timekeeper response on every read and mutation. The public
    // scoreboard strips operator information, which this authenticated console needs.
    return { ...scoreboard(snapshot), role, permissions, divisionName: snapshot.divisionName,
      timingAvailable: snapshot.timingAvailable, timing: snapshot.timing, linkedTimeout: snapshot.linkedTimeout };
  }

  async start(user: string, gameId: string, dto: LiveStartDto) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    if (dto.controlClock) requireDuty(game.role, 'clock');
    const existing = await tx.selectFrom('league.game_live_states').select(['scorer_device_id', 'scorer_user_id', 'finished_at']).where('game_id', '=', gameId).executeTakeFirst();
    if (game.status === 'live' && existing?.scorer_device_id === dto.deviceId && existing.scorer_user_id === user) return;
    if (game.status !== 'scheduled') throw new ConflictException(game.status === 'live' ? SCORER_MOVED : 'This game already has a final score');
    if (!game.home_season_team_id || !game.away_season_team_id) throw new BadRequestException('Both teams must be known before the game starts');
    const timing_mode = dto.timingMode ?? 'stats';
    const full = dto.fullSeconds ?? 24, short = dto.shortSeconds ?? 14;
    if (timing_mode !== 'stats' && process.env.ENABLE_GAME_TIMING !== 'true') throw new BadRequestException('Timing is not enabled');
    if (timing_mode === 'both' && short > full) throw new BadRequestException('Short reset cannot exceed full reset');
    const solo = timing_mode !== 'stats' && dto.controlClock;
    await tx.insertInto('league.game_live_states').values({
      timing_mode, timeout_seconds:dto.timeoutSeconds ?? 60, clock_changed_at:new Date(),
      ...(solo ? {clock_user_id:user, clock_device_id:dto.deviceId,clock_seen_at:new Date()} : {}), game_id: gameId, period: 1, period_count: dto.periodCount, period_minutes: dto.periodMinutes, overtime_minutes: dto.overtimeMinutes,
      bonus_fouls: dto.bonusFouls, clock_remaining_ms: dto.periodMinutes * 60_000, scorer_user_id: user, scorer_device_id: dto.deviceId, started_by_user_id: user,
      table_mode: 'solo', scorer_seen_at: new Date() }).execute();
    if(timing_mode==='both') await tx.insertInto('league.game_shot_clocks').values({game_id:gameId,full_seconds:full,short_seconds:short,remaining_ms:full*1000}).execute();
    await tx.updateTable('league.games').set({ status: 'live', updated_at: new Date() }).where('id', '=', gameId).execute();
    await sql`select pg_notify('game_live', ${gameId})`.execute(tx);
  }); return this.get(user, gameId); }

  async clock(user:string,gameId:string,kind:'claim'|'release'|'heartbeat'|'commands',dto:ControlDto|CommandDto|ClaimDto) {
    await this.db.transaction().execute(async tx=>{
      if(kind==='commands' && 'commandId' in dto){
        const request = scorerRequest(dto.action);
        const game = await this.writable(user, gameId, tx, request ? 'score' : 'clock');
        const solo = dto.action === 'chargeTimeout';
        if (solo) requireDuty(game.role, 'score');
        const state = request || solo
          ? await this.liveState(tx, gameId, dto.deviceId, user)
          : await this.openState(tx, gameId);
        const update=await applyCommand(tx,state,user,dto,[game.home_season_team_id, game.away_season_team_id]);
        if(update) await this.bump(tx,gameId,update);
        return;
      }
      await this.writable(user,gameId,tx,'clock');
      const s=await this.openState(tx,gameId);
      control(s,user,dto,kind==='claim'?dto:undefined);
      if(kind==='heartbeat'){
        await tx.updateTable('league.game_live_states').set({clock_seen_at:new Date()}).where('game_id','=',gameId).execute();
        return;
      }
      const claim=kind==='claim';
      await changeTimeoutClaim(tx, s, claim && !s.clock_device_id);
      await this.bump(tx,gameId,{clock_user_id:claim?user:null,clock_device_id:claim?dto.deviceId:null,
        clock_seen_at:claim?new Date():null,clock_changed_at:new Date(),clock_epoch:s.clock_epoch+1,clock_revision:s.clock_revision+1});
    });
    return kind==='heartbeat' ? {serverNow:Date.now()} : this.get(user, gameId);
  }

  // Cancelling undoes a start: the live record is deleted and the game is scheduled again, so it can be started
  // later, rescheduled or forfeited. The scorer can cancel while no plays are recorded; discarding plays is the owner's call.
  async cancel(user: string, gameId: string, dto: LiveCancelDto) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    const owner = game.owner_user_id === user;
    const state = await tx.selectFrom('league.game_live_states').select(['finished_at', 'scorer_device_id', 'scorer_user_id']).where('game_id', '=', gameId).executeTakeFirst();
    if (game.status !== 'live' || !state || state.finished_at) throw new BadRequestException('Only a live game can be cancelled');
    if (!owner && (state.scorer_device_id !== dto.deviceId || state.scorer_user_id !== user)) throw new ConflictException(SCORER_MOVED);
    const { plays } = await tx.selectFrom('league.game_events').select(sql<number>`count(*)::int`.as('plays')).where('game_id', '=', gameId)
      .where('kind', '<>', 'period_end').where('voided_at', 'is', null).executeTakeFirstOrThrow();
    if (plays > 0 && !owner) throw new ForbiddenException('Plays are already recorded, so only the league owner can cancel this game.');
    if (plays !== dto.plays) throw new ConflictException('The recorded plays changed. Review the game before cancelling it.');
    // Corrections, clock commands, shot clocks and display pairings go with their parent rows.
    await tx.deleteFrom('league.game_events').where('game_id', '=', gameId).execute();
    await tx.deleteFrom('league.game_participation').where('game_id', '=', gameId).execute();
    await tx.deleteFrom('league.game_live_states').where('game_id', '=', gameId).execute();
    await tx.updateTable('league.games').set({ status: 'scheduled', updated_at: new Date() }).where('id', '=', gameId).execute();
    await sql`select pg_notify('game_live', ${gameId})`.execute(tx);
  }); return this.get(user, gameId); }

  // Scoring ownership remains exclusive, including games created by the retired clock operator flow.
  async claim(user: string, gameId: string, deviceId: string) { await this.db.transaction().execute(async (tx) => {
    await this.writable(user, gameId, tx);
    const state = await this.openState(tx, gameId);
    if (state.scorer_device_id === deviceId && state.scorer_user_id === user) return;
    if (state.timing_mode !== 'stats') await changeTimeoutClaim(tx, state);
    await this.bump(tx, gameId, { scorer_device_id: deviceId, scorer_user_id: user, scorer_seen_at: new Date(),
      scorer_claim_id: sql`gen_random_uuid()` });
  }); return this.get(user, gameId); }

  // Plays carry IDs made on the device, so a batch sent again after a lost response is not counted twice.
  // Each play is checked on its own: valid plays are saved and the rest come back in `rejected` with the reason,
  // so one bad play in an offline batch never costs the scorer the others.
  async record(user: string, gameId: string, deviceId: string, events: LiveEventDto[]) {
    const rejected: { id: string; error: string }[] = [];
    await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    const state=await this.liveState(tx, gameId, deviceId, user);
    const sides = [game.home_season_team_id, game.away_season_team_id];
    const rosters = await tx.selectFrom('league.rosters').select(['id', 'season_team_id']).where('season_team_id', 'in', sides.filter((id): id is string => !!id)).execute();
    const rosterTeam = new Map(rosters.map((roster) => [roster.id, roster.season_team_id]));
    const known = new Set((await tx.selectFrom('league.game_events').select('id').where('id', 'in', events.map((event) => event.id)).execute()).map((row) => row.id));
    const reserved = state.timing_mode === 'stats' ? null : new Set((await tx.selectFrom('league.game_timeouts')
      .select('id').where('id', 'in', events.map((event) => event.id)).execute()).map((row) => row.id));
    let sequence = (await tx.selectFrom('league.game_events').select(sql<number>`coalesce(max(sequence), 0)`.as('last')).where('game_id', '=', gameId).executeTakeFirstOrThrow()).last;
    const fouls = new Map((await tx.selectFrom('league.game_events').select(['roster_id', sql<number>`count(*)::int`.as('count')]).where('game_id', '=', gameId)
      .where('kind', '=', 'foul').where('voided_at', 'is', null).where('roster_id', 'is not', null).groupBy('roster_id').execute()).map((row) => [row.roster_id!, row.count]));
    let saved = 0;
    for (const event of events) {
      if (known.has(event.id)) continue;
      const playerKind = (PLAYER_KINDS as readonly string[]).includes(event.kind);
      const problem = state.timing_mode !== 'stats' && (event.period > state.period || (event.clockMs ?? 0) > this.periodLength(state, event.period)) ? 'Invalid play time'
        : state.timing_mode !== 'stats' && event.kind === 'timeout' ? 'Use the team timeout controls for timed games.'
        : reserved?.has(event.id) ? 'This ID belongs to a team timeout.'
        : !sides.includes(event.seasonTeamId) ? 'A play must belong to one of the two teams'
        : playerKind && rosterTeam.get(event.rosterId ?? '') !== event.seasonTeamId ? 'Choose a player from that team’s roster'
        : !playerKind && event.rosterId ? 'A timeout belongs to the team, not a player'
        : (event.kind === 'points') !== (event.points !== undefined && event.points !== null) ? 'Points must be 1, 2 or 3 for a scoring play'
        : playerKind && (fouls.get(event.rosterId!) ?? 0) >= FOUL_LIMIT ? 'This player has fouled out, so no more plays can be recorded for them'
        : null;
      if (problem) { rejected.push({ id: event.id, error: problem }); continue; }
      if (event.kind === 'foul') fouls.set(event.rosterId!, (fouls.get(event.rosterId!) ?? 0) + 1);
      sequence += 1;
      await tx.insertInto('league.game_events').values({ id: event.id, game_id: gameId, sequence, kind: event.kind, points: event.kind === 'points' ? event.points! : null, season_team_id: event.seasonTeamId,
        roster_id: playerKind ? event.rosterId! : null, period: event.period, clock_ms: event.clockMs ?? null, recorded_by_user_id: user, device_id: deviceId, client_recorded_at: new Date(event.recordedAt) }).execute();
      known.add(event.id);
      saved += 1;
    }
    if (saved) await this.bump(tx, gameId);
    });
    return { ...(await this.get(user, gameId)), rejected };
  }

  async undo(user: string, gameId: string, deviceId: string, eventId: string) { await this.db.transaction().execute(async (tx) => {
    await this.writable(user, gameId, tx);
    await this.liveState(tx, gameId, deviceId, user);
    const event = await tx.selectFrom('league.game_events').select(['id', 'kind', 'voided_at']).where('id', '=', eventId).where('game_id', '=', gameId).executeTakeFirst();
    // A play the server never saved is a rejected change, not a sign that the game or access is gone.
    if (!event) throw new BadRequestException('This play was not saved, so there is nothing to undo.');
    if (event.kind === 'period_end') throw new BadRequestException('A period change cannot be undone');
    // Undo only the charge. Scoring access never gives control of the countdown.
    if (event.kind === 'timeout' && !event.voided_at) await tx.updateTable('league.game_timeouts')
      .set({ status: 'cancelled', updated_at: new Date() }).where('game_id', '=', gameId).where('id', '=', eventId).execute();
    if (!event.voided_at) await tx.updateTable('league.game_events').set({ voided_at: new Date(), voided_by_user_id: user }).where('id', '=', eventId).execute();
    await this.bump(tx, gameId);
  }); return this.get(user, gameId); }

  async participation(user: string, gameId: string, dto: LiveParticipationDto) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    await this.liveState(tx, gameId, dto.deviceId, user);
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
  }); return this.get(user, gameId); }

  async correct(user: string, gameId: string, eventId: string, dto: LiveCorrectionDto) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    const state = await this.liveState(tx, gameId, dto.deviceId, user);
    const original = await tx.selectFrom('league.game_events').selectAll().where('id', '=', eventId).where('game_id', '=', gameId).executeTakeFirst();
    if (!original) throw new BadRequestException('This play was not saved, so it cannot be corrected.');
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
    if (state.timing_mode !== 'stats' && (original.kind === 'timeout' || event.kind === 'timeout')) {
      if (event.kind !== original.kind || event.period !== original.period)
        throw new BadRequestException('A timed timeout can only be reassigned to the other team.');
      await tx.updateTable('league.game_timeouts').set({ season_team_id: event.seasonTeamId })
        .where('game_id', '=', gameId).where('id', '=', eventId).execute();
    }
    if (event.period > state.period || (event.clockMs ?? 0) > this.periodLength(state, event.period)) throw new BadRequestException('Choose a valid period and time remaining.');
    if ((event.kind === 'points') !== (event.points !== undefined && event.points !== null)) throw new BadRequestException('Only a scoring play has points.');
    if (event.kind === 'timeout') {
      if (event.rosterId) throw new BadRequestException('A timeout belongs to the team.');
    } else {
      const roster = event.rosterId && await tx.selectFrom('league.rosters').select('season_team_id').where('id', '=', event.rosterId).executeTakeFirst();
      if (!roster || roster.season_team_id !== event.seasonTeamId) throw new BadRequestException('Choose a player from that team.');
      if (event.kind === 'foul') {
        const fouls = await tx.selectFrom('league.game_events').select(sql<number>`count(*)::int`.as('count')).where('game_id', '=', gameId)
          .where('id', '!=', eventId).where('roster_id', '=', event.rosterId!).where('kind', '=', 'foul').where('voided_at', 'is', null).executeTakeFirstOrThrow();
        if (fouls.count >= FOUL_LIMIT) throw new BadRequestException('This player already has five fouls.');
      }
    }
    const before = { kind: original.kind, points: original.points, seasonTeamId: original.season_team_id, rosterId: original.roster_id, period: original.period, clockMs: original.clock_ms };
    await tx.insertInto('league.game_event_corrections').values({ id: dto.commandId, event_id: eventId, revision: original.revision + 1, before_value: before,
      after_value: after, reason, corrected_by_user_id: user }).execute();
    await tx.updateTable('league.game_events').set({ kind: after.kind, points: after.points, season_team_id: after.seasonTeamId, roster_id: after.rosterId,
      period: after.period, clock_ms: after.clockMs, revision: original.revision + 1 }).where('id', '=', eventId).execute();
    await this.bump(tx, gameId);
    await logGameActivity(tx, gameId, user, 'play.corrected');
  }); return this.get(user, gameId); }

  async history(user: string, gameId: string) {
    requireDuty((await this.access(user, gameId, this.db)).role, 'score');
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

  // Regulation periods follow each other; after the last one, another period is overtime and only allowed when tied.
  async nextPeriod(user: string, gameId: string, deviceId: string, dto: PeriodDto = {deviceId}) { await this.db.transaction().execute(async (tx) => {
    await this.writable(user, gameId, tx);
    const state = await this.liveState(tx, gameId, deviceId, user);
    if (dto.period !== undefined && dto.period !== state.period) {
      // The period already ended: this repeats a request whose response was lost, so return the current game.
      if (dto.period + 1 === state.period) return;
      throw new ConflictException('The period changed. Check the current scoreboard.');
    }
    checkPeriod(state,dto);
    await endPeriodTimeout(tx, state);
    if(state.timing_mode==='both') await tx.updateTable('league.game_shot_clocks').set({remaining_ms:sql`full_seconds * 1000`,running_since:null,visible:true}).where('game_id','=',gameId).execute();
    if (state.period >= 20) throw new BadRequestException('A game cannot have more periods');
    if (state.period >= state.period_count) {
      const current = await this.snapshot(gameId, tx);
      if (current.home.score !== current.away.score) throw new BadRequestException('Overtime is only played when the score is tied');
    }
    const last = (await tx.selectFrom('league.game_events').select(sql<number>`coalesce(max(sequence), 0)`.as('last')).where('game_id', '=', gameId).executeTakeFirstOrThrow()).last;
    await tx.insertInto('league.game_events').values({ id: sql<string>`gen_random_uuid()`, game_id: gameId, sequence: last + 1, kind: 'period_end', period: state.period, clock_ms: null, recorded_by_user_id: user, device_id: deviceId }).execute();
    await this.bump(tx, gameId, { period: state.period + 1, timeout_ms:null,timeout_since:null,shot_armed:true,clock_revision:state.clock_revision+1, clock_remaining_ms: this.periodLength(state, state.period + 1), clock_running_since: null,
      clock_changed_at: new Date(), clock_epoch: sql`clock_epoch + 1` });
  }); return this.get(user, gameId); }

  // The finish checklist settles who played: anyone with a counted play, plus the players ticked without one.
  private async settleAppearances(tx: Transaction<DB>, gameId: string, user: string, players: { rosterId: string; participation: string }[], recorded: Set<string>, ticked: string[]) {
    const known = new Set(players.map((player) => player.rosterId));
    if (ticked.some((id) => !known.has(id))) throw new BadRequestException('Choose players from this game.');
    const played = new Set([...recorded, ...ticked]);
    for (const player of players) player.participation = played.has(player.rosterId) ? 'played' : 'dnp';
    if (players.length) await tx.insertInto('league.game_participation')
      .values(players.map((player) => ({ game_id: gameId, roster_id: player.rosterId, status: player.participation, updated_by_user_id: user })))
      .onConflict((c) => c.columns(['game_id', 'roster_id']).doUpdateSet((eb) => ({ status: eb.ref('excluded.status'), updated_by_user_id: user, updated_at: new Date() }))).execute();
  }

  // Finishing writes the final score through the normal result path, so standings and brackets update as usual,
  // and replaces the game's player stats with the totals of its plays, flagging the winning team's best player.
  async finish(user: string, gameId: string, deviceId: string, dto: FinishDto = {deviceId}) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    const state = await this.liveState(tx, gameId, deviceId, user);
    const stopped = checkPeriod(state,dto);
    await endPeriodTimeout(tx, state);
    if(state.timing_mode==='both') await tx.updateTable('league.game_shot_clocks').set({running_since:null,remaining_ms:0}).where('game_id','=',gameId).execute();
    if (state.period < state.period_count) throw new BadRequestException('Play every regulation period before finishing the game');
    const current = await this.snapshot(gameId, tx);
    if (current.home.score === current.away.score) throw new BadRequestException('The score is tied. Start overtime to decide the game.');
    const players = [...current.home.players, ...current.away.players];
    if (dto.played) {
      const recorded = await tx.selectFrom('league.game_events').select('roster_id').distinct().where('game_id', '=', gameId)
        .where('voided_at', 'is', null).where('roster_id', 'is not', null).execute();
      await this.settleAppearances(tx, gameId, user, players, new Set(recorded.map((row) => row.roster_id!)), dto.played);
    }
    await tx.deleteFrom('league.player_game_stats').where('game_id', '=', gameId).execute();
    const lines = players.filter((line) => line.participation === 'played');
    const best = bestPlayer((current.home.score > current.away.score ? current.home : current.away).players);
    if (lines.length) await tx.insertInto('league.player_game_stats').values(lines.map((line) => ({ game_id: gameId, roster_id: line.rosterId, points: line.points, rebounds: line.rebounds,
      assists: line.assists, steals: line.steals, blocks: line.blocks, turnovers: line.turnovers, fouls: line.fouls, best_player: line.rosterId === best?.rosterId }))).execute();
    const { period_count: _a, period_minutes: _b, overtime_minutes: _c, bonus_fouls: _d, season_status: _e, season_archived_at: _f, league_archived_at: _g, organization_archived_at: _h, owner_user_id: _i, role: _role, ...row } = game;
    await this.league.recordGameResult(tx, game.season_id, row, { homeScore: current.home.score, awayScore: current.away.score });
    await this.bump(tx, gameId, { finished_at: new Date(), clock_device_id:null,clock_user_id:null,clock_seen_at:null,timeout_ms:null,timeout_since:null,
      clock_revision:state.clock_revision+1,clock_remaining_ms:stopped?.game??state.clock_remaining_ms,clock_running_since: null, clock_epoch: sql`clock_epoch + 1` });
  }); return this.get(user, gameId); }

  // Management can reopen a finished live game only while nothing after it depends on its result.
  async reopen(user: string, gameId: string) { await this.db.transaction().execute(async (tx) => {
    const game = await this.writable(user, gameId, tx);
    if (game.role !== 'owner' && game.role !== 'admin') throw new NotFoundException();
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
    await tx.updateTable('league.venue_displays').set({revoked_at:new Date()}).where('game_id','=',gameId).where('revoked_at','is',null).execute();
    await this.bump(tx, gameId, { finished_at: null,clock_revision:sql`clock_revision+1`, clock_running_since: null, scorer_device_id: null, scorer_user_id: null, scorer_seen_at: null, table_mode: 'solo',
      clock_device_id: null, clock_user_id: null, clock_seen_at: null, clock_changed_at: new Date(), clock_epoch: sql`clock_epoch + 1` });
    await logGameActivity(tx, gameId, user, 'game.reopened');
  }); return this.get(user, gameId); }
}
