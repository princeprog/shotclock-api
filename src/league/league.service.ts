import { canManage, capabilities, logActivity, logLeagueActivity, requireLeagueOwner } from './organization-access';
import { audit } from '../admin/audit';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import { DatabaseService } from '../database/database.service';
import type { DB } from '../database/db';
import { calculateStandings } from './standings';
import { bracketOrder, labelPending } from './bracket';
import { slugify, uniqueSlug } from './slug';
import { ForfeitDto } from './forfeit.dto';
import { paginationMeta } from '../common/pagination';
import { allowArchived, ensureNotArchived } from '../common/request-scope';
import { SecurityEventsService } from '../common/security-events.service';
import { ConfirmDeleteDto, CreateTeamDto, DivisionDto, PlayerDto, UpdateDivisionDto, UpdatePlayerDto, GameDto, GameFilterDto, JerseyDto, LeagueDto, NameDto, OrganizationSeasonFilterDto, OrganizationTeamFilterDto, OrganizationVenueFilterDto, PublicationDto, RosterDto, RosterFilterDto, ScoreDto, SeasonDto, SeasonFilterDto, TeamDto, VenueDto } from './league.dto';

// Whitelisted sort columns for paginated lists. Names sort case-insensitively; season statuses follow the lifecycle and team status sorts by its registration label.
const lifecycle = (column: string) => sql`case ${sql.ref(column)} when 'draft' then 1 when 'active' then 2 when 'completed' then 3 end`;
const seasonSortColumns = { name: sql`lower(s.name)`, league: sql`lower(l.name)`, status: lifecycle('s.status'), startDate: sql`s.start_date`, endDate: sql`s.end_date` };
const teamSortColumns = { name: sql`lower(t.name)`, league: sql`lower(l.name)`, season: sql`lower(s.name)`, division: sql`lower(d.name)`, status: sql`case when st.id is null then 'Not registered' else 'Registered' end` };
const sortDirection = (dir?: 'asc' | 'desc') => sql.raw(dir === 'desc' ? 'desc' : 'asc');

type Database = Kysely<DB> | Transaction<DB>;
const organizationColumns = ['id', 'name', 'owner_user_id', 'archived_at', 'created_at', 'updated_at'] as const;

// Check the relationship first so suspension never reveals an inaccessible resource.
// Unlike archive restrictions this applies to reads and to archive/restore/delete.
export function ensureNotSuspended(suspendedAt: Date | null) {
  if (suspendedAt) throw new ForbiddenException({ code: 'ORGANIZATION_SUSPENDED', message: 'Organization suspended' });
}

// Child lifecycle exceptions must never bypass an administrative archive.
function ensureOrganizationVisible(archivedAt?: Date | null) {
  if (archivedAt && process.env.INVITE_ONLY !== 'false') throw new NotFoundException();
}

export function requireActiveOrganization<T extends { suspended_at: Date | null; organization_archived_at?: Date | null }>(found: T | undefined) {
  if (!found) throw new NotFoundException();
  ensureOrganizationVisible(found.organization_archived_at);
  const { suspended_at, ...row } = found;
  ensureNotSuspended(suspended_at);
  return row;
}

const seasonDates = [sql<string | null>`start_date::text`.as('start_date'), sql<string | null>`end_date::text`.as('end_date')] as const;
// Whether a game was scored live, the running score of a live game, and the best player of a finished one, for game lists.
// The best player lookup uses the partial unique index on player_game_stats(game_id) where best_player.
export const liveScoreColumns = [
  sql<boolean>`exists (select 1 from league.game_live_states ls where ls.game_id = g.id)`.as('live_scored'),
  sql<number | null>`(select coalesce(sum(e.points), 0)::int from league.game_events e where e.game_id = g.id and e.voided_at is null and e.season_team_id = g.home_season_team_id)`.as('live_home_score'),
  sql<number | null>`(select coalesce(sum(e.points), 0)::int from league.game_events e where e.game_id = g.id and e.voided_at is null and e.season_team_id = g.away_season_team_id)`.as('live_away_score'),
] as const;

export const liveColumns = [
  ...liveScoreColumns,
  sql<{ name: string; points: number; rebounds: number; assists: number } | null>`(select json_build_object('name', p.first_name || ' ' || p.last_name, 'points', pgs.points, 'rebounds', pgs.rebounds, 'assists', pgs.assists)
    from league.player_game_stats pgs join league.rosters r on r.id = pgs.roster_id join league.players p on p.id = r.player_id where pgs.game_id = g.id and pgs.best_player)`.as('best_player'),
] as const;

@Injectable()
export class LeagueService {
  constructor(private readonly database: DatabaseService, private readonly events: SecurityEventsService) {}
  private requireOrganizationManagement() {
    if (process.env.INVITE_ONLY !== 'false') {
      throw new ForbiddenException('Only a platform administrator can create, archive, restore or delete organizations');
    }
  }
  private get db() { return this.database.db; }
  private name(value: string) { const result = value.trim(); if (!result) throw new BadRequestException('Name is required'); return result; }
  // Hold the organization row through each write so suspension and ownership
  // transfers cannot race the permission check. Child writes can share the lock.
  private async org(user: string, id: string, db: Database = this.db, update = false) {
    let query = db.selectFrom('league.organizations').select(organizationColumns).select('suspended_at')
      .where('id', '=', id).where(canManage(user, 'league.organizations.id', db.isTransaction));
    if (db.isTransaction) query = update ? query.forUpdate() : query.forShare();
    const found = await query.executeTakeFirst();
    ensureOrganizationVisible(found?.archived_at);
    const row = requireActiveOrganization(found);
    ensureNotArchived(row.archived_at);
    if (update && row.owner_user_id !== user) throw new ForbiddenException('Only the owner can change this organization.');
    return row;
  }
  private async league(user: string, id: string, db: Database = this.db) {
    const found = await db.selectFrom('league.leagues as l').innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
      .selectAll('l').select(['o.archived_at as organization_archived_at', 'o.suspended_at'])
      .where('l.id', '=', id).where(canManage(user, 'o.id', db.isTransaction))
      .$if(db.isTransaction, (q) => q.forShare('o')).executeTakeFirst();
    const { organization_archived_at, ...row } = requireActiveOrganization(found);
    ensureNotArchived(row.archived_at, organization_archived_at); return row;
  }
  private async season(user: string, id: string, db: Database = this.db, lock = false) {
    let q = db.selectFrom('league.seasons as s').innerJoin('league.leagues as l', 'l.id', 's.league_id')
      .innerJoin('league.organizations as o', 'o.id', 'l.organization_id').selectAll('s')
      .select(['l.archived_at as league_archived_at', 'o.archived_at as organization_archived_at', 'o.suspended_at'])
      .where('s.id', '=', id).where(canManage(user, 'o.id', db.isTransaction));
    if (lock) q = q.forUpdate('s');
    if (db.isTransaction) q = q.forShare('o');
    const { league_archived_at, organization_archived_at, ...row } = requireActiveOrganization(await q.executeTakeFirst());
    ensureNotArchived(row.archived_at, league_archived_at, organization_archived_at); return row;
  }
  private async team(user: string, id: string, db: Database = this.db) {
    const found = await db.selectFrom('league.teams as t').innerJoin('league.leagues as l', 'l.id', 't.league_id')
      .innerJoin('league.organizations as o', 'o.id', 'l.organization_id').selectAll('t')
      .select(['l.archived_at as league_archived_at', 'o.archived_at as organization_archived_at', 'o.suspended_at'])
      .where('t.id', '=', id).where(canManage(user, 'o.id', db.isTransaction))
      .$if(db.isTransaction, (q) => q.forShare('o')).executeTakeFirst();
    const { league_archived_at, organization_archived_at, ...row } = requireActiveOrganization(found);
    ensureNotArchived(league_archived_at, organization_archived_at); return row;
  }
  private editable(status: string) { if (status === 'completed') throw new BadRequestException('Completed seasons cannot be changed'); }
  private calendarDate(value: string, now = Date.now()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) throw new BadRequestException('A valid calendar date is required');
    const latestCivilDate = new Date(now + 14 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (value > latestCivilDate) throw new BadRequestException('Date of birth cannot be in the future');
    return value;
  }
  private ageRange(minAge: number | null, maxAge: number | null) {
    if (minAge !== null && maxAge !== null && minAge >= maxAge) throw new BadRequestException('Minimum age must be less than the upper age limit');
  }
  private eligible(birth: string | null, start: string | null, minAge: number | null, maxAge: number | null) {
    if (!birth) throw new BadRequestException('Player date of birth is required');
    this.calendarDate(birth);
    if (start && birth > start) throw new BadRequestException('Player was not born when the season started');
    if (minAge === null && maxAge === null) return;
    if (!start) throw new BadRequestException('A valid season start date is required');
    const years = Number(start.slice(0, 4)) - Number(birth.slice(0, 4)) - (start.slice(5) < birth.slice(5) ? 1 : 0);
    if ((minAge !== null && years < minAge) || (maxAge !== null && years >= maxAge)) throw new BadRequestException('Player is not eligible for this division');
  }
  private async playerLock(id: string, db: Database) { await sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`.execute(db); }
  private async scheduleLock(leagueId: string, db: Database) { await sql`select pg_advisory_xact_lock(hashtextextended('shotclock:schedule:league:' || ${leagueId}, 0))`.execute(db); }
  private requiresFork(user: string) {
    // A shared record may be edited in place only by the owner of all linked organizations.
    return sql<boolean>`exists (
      select 1 from league.organization_players as op_other
      join league.organizations as o_other on o_other.id = op_other.organization_id
      where op_other.player_id = p.id
      group by op_other.player_id
      having count(*) > 1 and bool_or(o_other.owner_user_id <> ${user})
    )`.as('requires_fork');
  }
  private async divisionForSeason(season: string, id: string | undefined, db: Database = this.db) {
    let query = db.selectFrom('league.divisions').selectAll().where('season_id', '=', season);
    if (id) query = query.where('id', '=', id);
    const divisions = await query.orderBy('id').execute();
    if (id && !divisions.length) throw new NotFoundException();
    if (!id && divisions.length !== 1) throw new BadRequestException('Select a division');
    return divisions[0];
  }
  private async ensureDivisionRegistrationsEditable(db: Database, divisionId: string) {
    const schedule = await db.selectFrom('league.division_schedules').select('id').where('division_id', '=', divisionId).executeTakeFirst();
    if (schedule) throw new BadRequestException('Team registrations cannot change after a schedule has been generated for the division');
  }
  private async division(user: string, id: string, db: Database = this.db) {
    const division = await db.selectFrom('league.divisions').selectAll().where('id', '=', id).executeTakeFirst();
    if (!division) throw new NotFoundException();
    await this.season(user, division.season_id, db);
    return division;
  }
  private async checkRegistrations(db: Database, filter: { seasonId?: string; divisionId?: string; playerId?: string }, overrides: { start?: string | null; minAge?: number | null; maxAge?: number | null; birth?: string | null } = {}) {
    let query = db.selectFrom('league.rosters as r').innerJoin('league.season_teams as st', 'st.id', 'r.season_team_id')
      .innerJoin('league.divisions as d', 'd.id', 'st.division_id').innerJoin('league.seasons as s', 's.id', 'st.season_id')
      .innerJoin('league.players as p', 'p.id', 'r.player_id')
      .select(['d.min_age', 'd.max_age', sql<string | null>`s.start_date::text`.as('start_date'), sql<string | null>`p.date_of_birth::text`.as('date_of_birth')]);
    if (filter.seasonId) query = query.where('s.id', '=', filter.seasonId);
    if (filter.divisionId) query = query.where('d.id', '=', filter.divisionId);
    if (filter.playerId) query = query.where('p.id', '=', filter.playerId);
    for (const row of await query.execute()) {
      const minAge = overrides.minAge !== undefined ? overrides.minAge : row.min_age;
      const maxAge = overrides.maxAge !== undefined ? overrides.maxAge : row.max_age;
      const birth = overrides.birth !== undefined ? overrides.birth : row.date_of_birth;
      const start = overrides.start !== undefined ? overrides.start : row.start_date;
      if (minAge !== null || maxAge !== null || (birth && start && birth > start)) this.eligible(birth, start, minAge, maxAge);
    }
  }
  private async mutation<T>(action: () => Promise<T>): Promise<T> {
    try { return await action(); } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') throw new ConflictException('A matching registration or jersey number already exists');
      throw error;
    }
  }

  private async venue(user: string, id: string, db: Database = this.db) {
    const found = await db.selectFrom('league.venues as v').innerJoin('league.leagues as l', 'l.id', 'v.league_id')
      .innerJoin('league.organizations as o', 'o.id', 'l.organization_id').selectAll('v')
      .select(['l.archived_at as league_archived_at', 'o.archived_at as organization_archived_at', 'o.suspended_at'])
      .where('v.id', '=', id).where(canManage(user, 'o.id', db.isTransaction))
      .$if(db.isTransaction, (q) => q.forShare('o')).executeTakeFirst();
    const { league_archived_at, organization_archived_at, ...venue } = requireActiveOrganization(found);
    ensureNotArchived(league_archived_at, organization_archived_at);
    return venue;
  }
  // History means a recorded result or player statistics; anything else can be deleted outright.
  private async hasHistory(db: Database, seasonIds: string[]) {
    if (!seasonIds.length) return false;
    const result = await db.selectFrom('league.games').select('id').where('season_id', 'in', seasonIds).where('status', '=', 'completed').executeTakeFirst();
    if (result) return true;
    const play = await db.selectFrom('league.game_events as e').innerJoin('league.games as g', 'g.id', 'e.game_id').select('e.id').where('g.season_id', 'in', seasonIds).executeTakeFirst();
    if (play) return true;
    const stat = await db.selectFrom('league.player_game_stats as pgs').innerJoin('league.games as g', 'g.id', 'pgs.game_id').select('pgs.id').where('g.season_id', 'in', seasonIds).executeTakeFirst();
    return !!stat;
  }
  private confirmName(name: string, dto: ConfirmDeleteDto) {
    if (dto.confirmName.trim() !== name.trim()) throw new BadRequestException('Type the name exactly to confirm');
  }
  // Foreign keys restrict deletes, so children are removed explicitly in dependency order.
  private async purgeSeasons(db: Database, seasonIds: string[]) {
    if (!seasonIds.length) return;
    const games = db.selectFrom('league.games').select('id').where('season_id', 'in', seasonIds);
    const rosters = db.selectFrom('league.rosters').select('id').where('season_id', 'in', seasonIds);
    await db.deleteFrom('league.player_game_stats').where((eb) => eb.or([eb('game_id', 'in', games), eb('roster_id', 'in', rosters)])).execute();
    await db.deleteFrom('league.game_events').where('game_id', 'in', games).execute();
    await db.deleteFrom('league.game_live_states').where('game_id', 'in', games).execute();
    await db.deleteFrom('league.games').where('season_id', 'in', seasonIds).execute();
    await db.deleteFrom('league.division_schedules').where('division_id', 'in', db.selectFrom('league.divisions').select('id').where('season_id', 'in', seasonIds)).execute();
    await db.deleteFrom('league.rosters').where('season_id', 'in', seasonIds).execute();
    await db.deleteFrom('league.season_teams').where('season_id', 'in', seasonIds).execute();
    await db.deleteFrom('league.divisions').where('season_id', 'in', seasonIds).execute();
    await db.deleteFrom('league.seasons').where('id', 'in', seasonIds).execute();
  }
  private async purgeLeagues(db: Database, leagueIds: string[]) {
    if (!leagueIds.length) return;
    for (const id of [...leagueIds].sort()) await this.scheduleLock(id, db);
    const seasons = await db.selectFrom('league.seasons').select('id').where('league_id', 'in', leagueIds).execute();
    await this.purgeSeasons(db, seasons.map((season) => season.id));
    await db.deleteFrom('league.teams').where('league_id', 'in', leagueIds).execute();
    await db.deleteFrom('league.venues').where('league_id', 'in', leagueIds).execute();
    await db.deleteFrom('league.league_members').where('league_id', 'in', leagueIds).execute();
    await db.deleteFrom('league.invitations').where('league_id', 'in', leagueIds).execute();
    await db.deleteFrom('league.leagues').where('id', 'in', leagueIds).execute();
  }
  private async seasonIdsForLeagues(db: Database, leagueIds: string[]) {
    if (!leagueIds.length) return [];
    return (await db.selectFrom('league.seasons').select('id').where('league_id', 'in', leagueIds).execute()).map((season) => season.id);
  }

  async archiveOrganization(user: string, id: string, archived: boolean) { return allowArchived(async () => {
    const row = await this.db.transaction().execute(async (tx) => {
      await this.org(user, id, tx, true);
      this.requireOrganizationManagement();
      return tx.updateTable('league.organizations').set({ archived_at: archived ? new Date() : null, updated_at: new Date() })
        .where('id', '=', id).returning(organizationColumns).executeTakeFirstOrThrow();
    });
    await this.events.record(archived ? 'organization_archived' : 'organization_restored', { userId: user, metadata: { organizationId: id, name: row.name } });
    return row;
  }); }
  async deleteOrganization(user: string, id: string, dto: ConfirmDeleteDto) { return allowArchived(() => this.db.transaction().execute(async (tx) => {
    const org = await this.org(user, id, tx, true);
    this.requireOrganizationManagement();
    this.confirmName(org.name, dto);
    const leagueIds = (await tx.selectFrom('league.leagues').select('id').where('organization_id', '=', id).execute()).map((league) => league.id);
    if (!org.archived_at && await this.hasHistory(tx, await this.seasonIdsForLeagues(tx, leagueIds))) throw new ConflictException('This organization has recorded results. Archive it instead.');
    await this.purgeLeagues(tx, leagueIds);
    const players = (await tx.selectFrom('league.organization_players').select('player_id').where('organization_id', '=', id).execute()).map((row) => row.player_id);
    await tx.deleteFrom('league.organization_players').where('organization_id', '=', id).execute();
    if (players.length) await tx.deleteFrom('league.players').where('id', 'in', players)
      .where(({ not, exists, selectFrom }) => not(exists(selectFrom('league.organization_players as op').select('op.player_id').whereRef('op.player_id', '=', 'league.players.id'))))
      .where(({ not, exists, selectFrom }) => not(exists(selectFrom('league.rosters as r').select('r.id').whereRef('r.player_id', '=', 'league.players.id')))).execute();
    await tx.deleteFrom('league.organizations').where('id', '=', id).execute();
    return { deleted: true, name: org.name };
  })).then(async ({ name }) => { await this.events.record('organization_deleted', { userId: user, metadata: { organizationId: id, name } }); return { deleted: true }; }); }
  async archiveLeague(user: string, id: string, archived: boolean) { return allowArchived(async () => {
    const row = await this.db.transaction().execute(async (tx) => {
      const league = await this.league(user, id, tx);
      if (!archived) {
        const org = await tx.selectFrom('league.organizations').select('archived_at').where('id', '=', league.organization_id).executeTakeFirstOrThrow();
        if (org.archived_at) throw new ConflictException('Restore the organization first');
      }
      await logActivity(tx, league.organization_id, user, archived ? 'league.archived' : 'league.restored', id);
      return tx.updateTable('league.leagues').set({ archived_at: archived ? new Date() : null, updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
    });
    await this.events.record(archived ? 'league_archived' : 'league_restored', { userId: user, metadata: { leagueId: id, name: row.name } });
    return row;
  }); }
  async deleteLeague(user: string, id: string, dto: ConfirmDeleteDto) { return allowArchived(() => this.db.transaction().execute(async (tx) => {
    const league = await this.league(user, id, tx);
    await logActivity(tx, await requireLeagueOwner(tx, id, user), user, 'league.deleted', id);
    this.confirmName(league.name, dto);
    if (!league.archived_at && await this.hasHistory(tx, await this.seasonIdsForLeagues(tx, [id]))) throw new ConflictException('This league has recorded results. Archive it instead.');
    await this.purgeLeagues(tx, [id]);
    return { deleted: true, organization_id: league.organization_id, name: league.name };
  })).then(async ({ name, ...result }) => { await this.events.record('league_deleted', { userId: user, metadata: { leagueId: id, name } }); return result; }); }
  async archiveSeason(user: string, id: string, archived: boolean) { return allowArchived(async () => {
    const row = await this.db.transaction().execute(async (tx) => {
      const season = await this.season(user, id, tx);
      if (!archived) {
        const parent = await tx.selectFrom('league.leagues as l').innerJoin('league.organizations as o', 'o.id', 'l.organization_id').select(['l.archived_at as league_archived_at', 'o.archived_at as organization_archived_at']).where('l.id', '=', season.league_id).executeTakeFirstOrThrow();
        if (parent.organization_archived_at) throw new ConflictException('Restore the organization first');
        if (parent.league_archived_at) throw new ConflictException('Restore the league first');
      }
      await logLeagueActivity(tx, season.league_id, user, archived ? 'season.archived' : 'season.restored', id);
      return tx.updateTable('league.seasons').set({ archived_at: archived ? new Date() : null, updated_at: new Date() }).where('id', '=', id).returningAll().returning(seasonDates).executeTakeFirstOrThrow();
    });
    await this.events.record(archived ? 'season_archived' : 'season_restored', { userId: user, metadata: { seasonId: id, name: row.name } });
    return row;
  }); }
  async deleteSeason(user: string, id: string, dto: ConfirmDeleteDto) { return allowArchived(() => this.db.transaction().execute(async (tx) => {
    const season = await this.season(user, id, tx, true);
    await logActivity(tx, await requireLeagueOwner(tx, season.league_id, user), user, 'season.deleted', id);
    this.confirmName(season.name, dto);
    if (!season.archived_at && await this.hasHistory(tx, [id])) throw new ConflictException('This season has recorded results. Archive it instead.');
    await this.scheduleLock(season.league_id, tx);
    await this.purgeSeasons(tx, [id]);
    return { deleted: true, league_id: season.league_id, name: season.name };
  })).then(async ({ name, ...result }) => { await this.events.record('season_deleted', { userId: user, metadata: { seasonId: id, name } }); return result; }); }
  async deleteTeam(user: string, id: string) { return this.db.transaction().execute(async (tx) => {
    const team = await this.team(user, id, tx);
    await logActivity(tx, await requireLeagueOwner(tx, team.league_id, user), user, 'team.deleted', id);
    await this.scheduleLock(team.league_id, tx);
    const registrations = await tx.selectFrom('league.season_teams').select(['id', 'division_id']).where('team_id', '=', id).execute();
    const ids = registrations.map((registration) => registration.id);
    if (ids.length) {
      const game = await tx.selectFrom('league.games').select('id').where((eb) => eb.or([eb('home_season_team_id', 'in', ids), eb('away_season_team_id', 'in', ids)])).executeTakeFirst();
      if (game) throw new ConflictException('This team has games, so it stays for the record.');
      for (const registration of registrations) await this.ensureDivisionRegistrationsEditable(tx, registration.division_id);
      await tx.deleteFrom('league.rosters').where('season_team_id', 'in', ids).execute();
      await tx.deleteFrom('league.season_teams').where('id', 'in', ids).execute();
    }
    await tx.deleteFrom('league.teams').where('id', '=', id).execute();
    return { deleted: true, league_id: team.league_id, name: team.name };
  }).then(async ({ name, ...result }) => { await this.events.record('team_deleted', { userId: user, metadata: { teamId: id, name } }); return result; }); }
  async deletePlayer(user: string, organization: string, playerId: string) { return this.db.transaction().execute(async (tx) => {
    const org = await this.org(user, organization, tx);
    if (org.owner_user_id !== user) throw new ForbiddenException('Only the owner can permanently delete players.');
    await logActivity(tx, organization, user, 'player.deleted', playerId);
    await this.playerLock(playerId, tx);
    const link = await tx.selectFrom('league.organization_players').select('player_id').where('organization_id', '=', organization).where('player_id', '=', playerId).executeTakeFirst();
    if (!link) throw new NotFoundException();
    const rosters = await tx.selectFrom('league.rosters as r').innerJoin('league.seasons as s', 's.id', 'r.season_id').innerJoin('league.leagues as l', 'l.id', 's.league_id')
      .select(['r.id', 's.status']).where('r.player_id', '=', playerId).where('l.organization_id', '=', organization).execute();
    if (rosters.some((roster) => roster.status !== 'draft')) throw new ConflictException('This player is on a roster in a started season, so they stay for the record.');
    const rosterIds = rosters.map((roster) => roster.id);
    if (rosterIds.length) {
      const stat = await tx.selectFrom('league.player_game_stats').select('id').where('roster_id', 'in', rosterIds).executeTakeFirst();
      if (stat) throw new ConflictException('This player has game statistics, so they stay for the record.');
      await tx.deleteFrom('league.rosters').where('id', 'in', rosterIds).execute();
    }
    await tx.deleteFrom('league.organization_players').where('organization_id', '=', organization).where('player_id', '=', playerId).execute();
    const otherLink = await tx.selectFrom('league.organization_players').select('player_id').where('player_id', '=', playerId).executeTakeFirst();
    const otherRoster = await tx.selectFrom('league.rosters').select('id').where('player_id', '=', playerId).executeTakeFirst();
    if (!otherLink && !otherRoster) await tx.deleteFrom('league.players').where('id', '=', playerId).execute();
    return { deleted: true };
  }).then(async (result) => { await this.events.record('player_deleted', { userId: user, metadata: { organizationId: organization, playerId } }); return result; }); }
  async deleteVenue(user: string, id: string) { return this.db.transaction().execute(async (tx) => {
    const venue = await this.venue(user, id, tx);
    await logActivity(tx, await requireLeagueOwner(tx, venue.league_id, user), user, 'venue.deleted', id);
    const game = await tx.selectFrom('league.games').select('id').where('venue_id', '=', id).executeTakeFirst();
    const change = await tx.selectFrom('league.game_schedule_changes').select('id').where((eb) => eb.or([eb('old_venue_id', '=', id), eb('new_venue_id', '=', id)])).executeTakeFirst();
    if (game || change) throw new ConflictException('This venue has games, so it stays for the record.');
    await tx.deleteFrom('league.venues').where('id', '=', id).execute();
    return { deleted: true, league_id: venue.league_id, name: venue.name };
  }).then(async ({ name, ...result }) => { await this.events.record('venue_deleted', { userId: user, metadata: { venueId: id, name } }); return result; }); }


  async organizations(user: string, archived = false) {
    if (archived && process.env.INVITE_ONLY !== 'false') return Promise.resolve([]);
    const rows = await this.db.selectFrom('league.organizations as o').select(['id', 'name', 'archived_at', 'suspended_at'])
      .select(sql<'owner' | 'admin'>`case when o.owner_user_id = ${user} then 'owner' else 'admin' end`.as('role'))
      .where(canManage(user, 'o.id', false)).where('archived_at', archived ? 'is not' : 'is', null).orderBy('name').execute();
    return rows.map(row => ({ ...row, capabilities: capabilities(row.role) }));
  }
  async createOrganization(user: string, dto: NameDto) {
    this.requireOrganizationManagement();
    return this.db.insertInto('league.organizations').values({ owner_user_id: user, name: this.name(dto.name) })
      .returning(organizationColumns).executeTakeFirstOrThrow();
  }
  async getOrganization(user: string, id: string) {
    const org = await this.org(user, id);
    const role = org.owner_user_id === user ? 'owner' : 'admin';
    return { ...org, role, capabilities: capabilities(role) };
  }
  async editOrganization(user: string, id: string, dto: NameDto) { return this.db.transaction().execute(async (tx) => {
    const previous = await this.org(user, id, tx, true);
    await logActivity(tx, id, user, 'organization.renamed', id);
    const name = this.name(dto.name);
    const owner = await tx.selectFrom('auth.users').select('email').where('id', '=', user).executeTakeFirstOrThrow();
    await audit(tx, 'organization_renamed', { userId: user, email: owner.email }, { id, name }, { previousName: previous.name });
    return tx.updateTable('league.organizations').set({ name, updated_at: new Date() })
      .where('id', '=', id).returning(organizationColumns).executeTakeFirstOrThrow();
  }); }
  async leagues(user: string, org: string, archived = false) { await this.org(user, org); return this.db.selectFrom('league.leagues').selectAll().where('organization_id', '=', org).where('archived_at', archived ? 'is not' : 'is', null).orderBy('name').execute(); }
  private timeZone(value: string | null | undefined) {
    const zone = value?.trim();
    if (!zone) return null;
    try { new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(); } catch { throw new BadRequestException('Choose a valid time zone'); }
    return zone;
  }
  async createLeague(user: string, org: string, dto: LeagueDto) { return this.db.transaction().execute(async (tx) => {
    await this.org(user, org, tx);
    const row = await tx.insertInto('league.leagues').values({ organization_id: org, name: this.name(dto.name), location: dto.location?.trim() || null, time_zone: this.timeZone(dto.timeZone) }).returningAll().executeTakeFirstOrThrow();
    await logActivity(tx, org, user, 'league.created', row.id);
    return row;
  }); }
  async getLeague(user: string, id: string) { return this.league(user, id); }
  async editLeague(user: string, id: string, dto: LeagueDto) { return this.db.transaction().execute(async (tx) => {
    const league = await this.league(user, id, tx);
    await logActivity(tx, league.organization_id, user, 'league.updated', id);
    return tx.updateTable('league.leagues').set({ name: this.name(dto.name), location: dto.location?.trim() || null, time_zone: dto.timeZone === undefined ? league.time_zone : this.timeZone(dto.timeZone),
      period_count: dto.periodCount ?? league.period_count, period_minutes: dto.periodMinutes ?? league.period_minutes, overtime_minutes: dto.overtimeMinutes ?? league.overtime_minutes, bonus_fouls: dto.bonusFouls ?? league.bonus_fouls,
      updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
  }); }
  // Publishing shows the league on the public website. The first publish derives a web address from the league name.
  async publication(user: string, id: string, dto: PublicationDto) { return this.db.transaction().execute(async (tx) => {
    const league = await this.league(user, id, tx);
    await sql`select pg_advisory_xact_lock(hashtextextended('shotclock:league-slug', 0))`.execute(tx);
    await requireLeagueOwner(tx, id, user);
    await logActivity(tx, league.organization_id, user, dto.published ? 'league.published' : 'league.unpublished', id);
    let slug = dto.slug ?? league.slug;
    if (!slug && dto.published) {
      const base = slugify(league.name, 'league');
      const taken = await tx.selectFrom('league.leagues').select('slug').where('slug', 'like', `${base}%`).execute();
      slug = uniqueSlug(base, new Set(taken.map((row) => row.slug!)));
    } else if (slug && slug !== league.slug) {
      const other = await tx.selectFrom('league.leagues').select('id').where('slug', '=', slug).where('id', '<>', id).executeTakeFirst();
      if (other) throw new ConflictException('That web address is already used by another league');
    }
    return tx.updateTable('league.leagues').set({ slug, published_at: dto.published ? (league.published_at ?? new Date()) : null, updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
  }); }
  async organizationSeasons(user: string, organization: string, filters: OrganizationSeasonFilterDto = {}) {
    await this.org(user, organization);
    if (filters.leagueId) {
      const league = await this.league(user, filters.leagueId);
      if (league.organization_id !== organization) throw new NotFoundException();
    }
    let query = this.db.selectFrom('league.seasons as s').innerJoin('league.leagues as l', 'l.id', 's.league_id')
      .selectAll('s').select(['l.name as league_name', sql<string | null>`s.start_date::text`.as('start_date'), sql<string | null>`s.end_date::text`.as('end_date')])
      .where('l.organization_id', '=', organization);
    if (filters.leagueId) query = query.where('s.league_id', '=', filters.leagueId);
    if (filters.status) query = query.where('s.status', '=', filters.status);
    // A season counts as archived when it or its league is archived.
    query = filters.archived === 'true'
      ? query.where((eb) => eb.or([eb('s.archived_at', 'is not', null), eb('l.archived_at', 'is not', null)]))
      : query.where('s.archived_at', 'is', null).where('l.archived_at', 'is', null);
    const search = filters.search?.trim();
    if (search) query = query.where('s.name', 'ilike', `%${search.replace(/[\\%_]/g, '\\$&')}%`);
    const count = await query.clearSelect().select(({ fn }) => fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
    const meta = paginationMeta(Number(count.total), filters.page ?? 1, filters.pageSize ?? 10);
    const sorted = filters.sortBy ? query.orderBy(sql`${seasonSortColumns[filters.sortBy]} ${sortDirection(filters.sortDir)} nulls last`) : query;
    const items = await sorted.orderBy('s.created_at', 'desc').orderBy('s.id', 'desc').limit(meta.pageSize).offset((meta.page - 1) * meta.pageSize).execute();
    return { items, ...meta };
  }
  async seasons(user: string, league: string, filters: SeasonFilterDto = {}) {
    await this.league(user, league);
    let query = this.db.selectFrom('league.seasons').selectAll().select(seasonDates).where('league_id', '=', league).where('archived_at', filters.archived === 'true' ? 'is not' : 'is', null);
    if (filters.status) query = query.where('status', '=', filters.status);
    const search = filters.search?.trim();
    if (search) query = query.where('name', 'ilike', `%${search.replace(/[\\%_]/g, '\\$&')}%`);
    const ordered = query.orderBy('created_at', 'desc').orderBy('id', 'desc');
    if (filters.page === undefined && filters.pageSize === undefined) return ordered.execute();
    const count = await query.clearSelect().select(({ fn }) => fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
    const meta = paginationMeta(Number(count.total), filters.page ?? 1, filters.pageSize ?? 10);
    const items = await ordered.limit(meta.pageSize).offset((meta.page - 1) * meta.pageSize).execute();
    return { items, ...meta };
  }
  private dates(dto: SeasonDto) {
    if ((dto.startDate && !/^\d{4}-\d{2}-\d{2}$/.test(dto.startDate)) || (dto.endDate && !/^\d{4}-\d{2}-\d{2}$/.test(dto.endDate)) || (dto.startDate && dto.endDate && dto.startDate > dto.endDate)) throw new BadRequestException('Invalid season date range');
    return { name: this.name(dto.name), start_date: dto.startDate ?? null, end_date: dto.endDate ?? null };
  }
  async createSeason(user: string, league: string, dto: SeasonDto) { return this.db.transaction().execute(async (tx) => {
    await this.league(user, league, tx);
    const values = this.dates(dto);
    // The web address is fixed at creation so renaming a season keeps existing links working.
    await sql`select pg_advisory_xact_lock(hashtextextended('shotclock:season-slug:' || ${league}, 0))`.execute(tx);
    const taken = await tx.selectFrom('league.seasons').select('slug').where('league_id', '=', league).execute();
    const slug = uniqueSlug(slugify(values.name, 'season'), new Set(taken.map((row) => row.slug)));
    const season = await tx.insertInto('league.seasons').values({ league_id: league, ...values, slug }).returningAll().returning(seasonDates).executeTakeFirstOrThrow();
    await tx.insertInto('league.divisions').values({ season_id: season.id, name: 'Open', max_age: null }).execute();
    await logLeagueActivity(tx, league, user, 'season.created', season.id);
    return season;
  }); }
  async getSeason(user: string, id: string) { await this.season(user, id); return this.db.selectFrom('league.seasons').selectAll().select(seasonDates).where('id', '=', id).executeTakeFirstOrThrow(); }
  async editSeason(user: string, id: string, dto: SeasonDto) { return this.db.transaction().execute(async (tx) => { const season = await this.season(user, id, tx, true); this.editable(season.status); const dates = this.dates(dto); await this.checkRegistrations(tx, { seasonId: id }, { start: dates.start_date }); await logLeagueActivity(tx, season.league_id, user, 'season.updated', id); return tx.updateTable('league.seasons').set({ ...dates, updated_at: new Date() }).where('id', '=', id).returningAll().returning(seasonDates).executeTakeFirstOrThrow(); }); }
  async divisions(user: string, seasonId: string) { await this.season(user, seasonId); return this.db.selectFrom('league.divisions').selectAll().where('season_id', '=', seasonId).orderBy('name').orderBy('id').execute(); }
  async createDivision(user: string, seasonId: string, dto: DivisionDto) { return this.mutation(() => this.db.transaction().execute(async (tx) => { const season = await this.season(user, seasonId, tx, true); this.editable(season.status); const minAge = dto.minAge ?? null; const maxAge = dto.maxAge ?? null; this.ageRange(minAge, maxAge); return tx.insertInto('league.divisions').values({ season_id: seasonId, name: this.name(dto.name), min_age: minAge, max_age: maxAge }).returningAll().executeTakeFirstOrThrow(); })); }
  async editDivision(user: string, id: string, dto: UpdateDivisionDto) { return this.mutation(() => this.db.transaction().execute(async (tx) => { const initial = await this.division(user, id, tx); const season = await this.season(user, initial.season_id, tx, true); this.editable(season.status); const division = await this.division(user, id, tx); const minAge = dto.minAge === undefined ? division.min_age : dto.minAge; const maxAge = dto.maxAge === undefined ? division.max_age : dto.maxAge; this.ageRange(minAge, maxAge); await this.checkRegistrations(tx, { divisionId: id }, { minAge, maxAge }); return tx.updateTable('league.divisions').set({ name: dto.name === undefined ? division.name : this.name(dto.name), min_age: minAge, max_age: maxAge, updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow(); })); }
  async deleteDivision(user: string, id: string) {
    return this.db.transaction().execute(async tx => {
      const division = await this.division(user, id, tx);
      const season = await this.season(user, division.season_id, tx, true);
      const org = await requireLeagueOwner(tx, season.league_id, user);
      if (season.status !== 'draft') throw new BadRequestException('Divisions can only be deleted in draft seasons');
      const team = await tx.selectFrom('league.season_teams').select('id').where('division_id', '=', id).executeTakeFirst();
      const game = await tx.selectFrom('league.games').select('id').where('division_id', '=', id).executeTakeFirst();
      if (team || game) throw new BadRequestException('Only empty divisions can be deleted');
      await tx.deleteFrom('league.divisions').where('id', '=', id).execute();
      await logActivity(tx, org, user, 'division.deleted', id);
      return { deleted: true };
    });
  }
  async transition(user: string, id: string, status: 'draft' | 'active' | 'completed') {
    const season = await this.applyTransition(user, id, status);
    if (status === 'draft') await this.events.record('season_returned_to_draft', { userId: user, metadata: { seasonId: id, name: season.name } });
    return season;
  }
  private async applyTransition(user: string, id: string, status: 'draft' | 'active' | 'completed') { return this.db.transaction().execute(async (tx) => {
    const season = await this.season(user, id, tx, true);
    if ((status === 'draft' && season.status !== 'active') || (status === 'active' && season.status !== 'draft') || (status === 'completed' && season.status !== 'active')) throw new BadRequestException('Invalid season transition');
    if (status === 'draft' && await this.hasHistory(tx, [id])) throw new BadRequestException('Seasons with recorded results can’t return to draft');
    if (status === 'completed') {
      const games = await tx.selectFrom('league.games').select(['status', 'stage', 'schedule_id', 'division_id']).where('season_id', '=', id).execute();
      if (!games.length || games.some((game) => game.status !== 'completed')) throw new BadRequestException('Complete all games before completing the season');
      const schedules = await tx.selectFrom('league.division_schedules as ds').innerJoin('league.divisions as d', 'd.id', 'ds.division_id')
        .select(['ds.id', 'ds.division_id', 'ds.third_place']).where('d.season_id', '=', id).where('ds.playoffs', '=', true).execute();
      for (const schedule of schedules) {
        const hasCompleted = (stage: string) => games.some((game) => game.schedule_id === schedule.id && game.division_id === schedule.division_id && game.stage === stage && game.status === 'completed');
        if (!hasCompleted('final') || (schedule.third_place && !hasCompleted('third_place'))) throw new BadRequestException('Complete the required playoff games before completing the season');
      }
    }
    await logLeagueActivity(tx, season.league_id, user, 'season.' + status, id);
    return tx.updateTable('league.seasons').set({ status, updated_at: new Date() }).where('id', '=', id).returningAll().returning(seasonDates).executeTakeFirstOrThrow();
  }); }
  async teams(user: string, league: string) { await this.league(user, league); return this.db.selectFrom('league.teams').selectAll().where('league_id', '=', league).orderBy('name').execute(); }
  async organizationTeamSeasons(user: string, organization: string) {
    await this.org(user, organization);
    return this.db.selectFrom('league.seasons as s').innerJoin('league.leagues as l', 'l.id', 's.league_id')
      .select(['s.id', 's.name', 's.league_id', 's.status', 'l.name as league_name'])
      .where('l.organization_id', '=', organization).where('l.archived_at', 'is', null).where('s.archived_at', 'is', null).orderBy('l.name').orderBy('s.name').orderBy('s.id').execute();
  }
  async organizationTeams(user: string, organization: string, filters: OrganizationTeamFilterDto = {}) {
    await this.org(user, organization);
    if (filters.leagueId) {
      const league = await this.league(user, filters.leagueId);
      if (league.organization_id !== organization) throw new NotFoundException();
    }
    if (filters.seasonId) {
      const season = await this.season(user, filters.seasonId);
      const league = await this.league(user, season.league_id);
      if (league.organization_id !== organization || (filters.leagueId && filters.leagueId !== season.league_id)) throw new NotFoundException();
    }
    let query = this.db.selectFrom('league.teams as t')
      .innerJoin('league.leagues as l', 'l.id', 't.league_id')
      .leftJoin('league.season_teams as st', 'st.team_id', 't.id')
      .leftJoin('league.seasons as s', 's.id', 'st.season_id')
      .leftJoin('league.divisions as d', 'd.id', 'st.division_id')
      .select(['t.id', 't.name', 't.abbreviation', 't.league_id', 'l.name as league_name', 'st.id as season_team_id', 's.id as season_id', 's.name as season_name', 's.status as season_status', 'st.division_id', 'd.name as division_name'])
      .where('l.organization_id', '=', organization).where('l.archived_at', 'is', null);
    if (filters.leagueId) query = query.where('t.league_id', '=', filters.leagueId);
    const paginated = filters.page !== undefined || filters.pageSize !== undefined;
    if (filters.seasonId) {
      const seasonId = filters.seasonId;
      query = paginated
        ? query.where('st.season_id', '=', seasonId)
        : query.where(({ exists, selectFrom }) => exists(selectFrom('league.season_teams as selected').select('selected.id').whereRef('selected.team_id', '=', 't.id').where('selected.season_id', '=', seasonId)));
    }
    if (filters.divisionId) { if (!filters.seasonId) throw new BadRequestException('A season is required when filtering by division'); await this.divisionForSeason(filters.seasonId, filters.divisionId); query = query.where('st.division_id', '=', filters.divisionId); }
    const search = filters.search?.trim();
    if (search) query = query.where('t.name', 'ilike', `%${search.replace(/[\\%_]/g, '\\$&')}%`);
    const sorted = filters.sortBy ? query.orderBy(sql`${teamSortColumns[filters.sortBy]} ${sortDirection(filters.sortDir)} nulls last`) : query;
    const ordered = sorted.orderBy('t.name').orderBy('t.id').orderBy('s.name').orderBy('s.id');
    if (!paginated) return ordered.execute();
    const count = await query.clearSelect().select(({ fn }) => fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
    const meta = paginationMeta(Number(count.total), filters.page ?? 1, filters.pageSize ?? 10);
    const items = await ordered.orderBy('st.id').limit(meta.pageSize).offset((meta.page - 1) * meta.pageSize).execute();
    return { items, ...meta };
  }
  async createTeam(user: string, league: string, dto: CreateTeamDto) { return this.db.transaction().execute(async (tx) => {
    await this.league(user, league, tx);
    const season = await this.season(user, dto.seasonId, tx, true);
    if (season.league_id !== league) throw new NotFoundException();
    this.editable(season.status);
    if (dto.divisionId && dto.divisionIds) throw new BadRequestException('Choose either divisionId or divisionIds');
    const divisionIds = dto.divisionIds ?? [dto.divisionId];
    const divisions: Awaited<ReturnType<typeof this.divisionForSeason>>[] = [];
    for (const id of divisionIds) divisions.push(await this.divisionForSeason(season.id, id, tx));
    for (const division of divisions) await this.ensureDivisionRegistrationsEditable(tx, division.id);
    const team = await tx.insertInto('league.teams').values({ league_id: league, name: this.name(dto.name), abbreviation: dto.abbreviation?.trim() || null }).returningAll().executeTakeFirstOrThrow();
    await tx.insertInto('league.season_teams').values(divisions.map((division) => ({ season_id: dto.seasonId, division_id: division.id, league_id: league, team_id: team.id, status: 'active' }))).execute();
    return { ...team, division_id: divisions[0].id, division_name: divisions[0].name };
  }); }
  async getTeam(user: string, id: string) { return this.team(user, id); }
  async editTeam(user: string, id: string, dto: TeamDto) { return this.db.transaction().execute(async (tx) => {
    await this.team(user, id, tx);
    return tx.updateTable('league.teams').set({ name: this.name(dto.name), abbreviation: dto.abbreviation?.trim() || null, updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
  }); }
  async seasonTeams(user: string, season: string, divisionId?: string) { await this.season(user, season); const division = await this.divisionForSeason(season, divisionId); return this.db.selectFrom('league.season_teams as st').innerJoin('league.teams as t', 't.id', 'st.team_id').innerJoin('league.divisions as d', 'd.id', 'st.division_id').select(['st.id', 'st.team_id', 'st.division_id', 'd.name as division_name', 't.name', 't.abbreviation']).where('st.season_id', '=', season).where('st.division_id', '=', division.id).orderBy('t.name').execute(); }
  async registerTeam(user: string, id: string, teamId: string, divisionId?: string) { return this.mutation(() => this.db.transaction().execute(async (tx) => { const season = await this.season(user, id, tx, true); this.editable(season.status); const team = await this.team(user, teamId, tx); if (team.league_id !== season.league_id) throw new NotFoundException(); const division = await this.divisionForSeason(id, divisionId, tx); await this.ensureDivisionRegistrationsEditable(tx, division.id); const registration = await tx.insertInto('league.season_teams').values({ season_id: id, division_id: division.id, league_id: season.league_id, team_id: teamId, status: 'active' }).returningAll().executeTakeFirstOrThrow(); return { ...registration, division_name: division.name }; })); }
  private async seasonTeam(user: string, id: string, db: Database = this.db) {
    const row = await db.selectFrom('league.season_teams').selectAll().where('id', '=', id).executeTakeFirst(); if (!row) throw new NotFoundException(); await this.season(user, row.season_id, db); return row;
  }
  private async draftTeamRegistration(user: string, id: string, tx: Database) {
    const initial = await this.seasonTeam(user, id, tx);
    const season = await this.season(user, initial.season_id, tx, true);
    if (season.status !== 'draft') throw new BadRequestException('Team registration corrections require a draft season');
    const team = await this.seasonTeam(user, id, tx);
    return { team, season };
  }
  private async ensureNoGames(tx: Database, id: string) {
    const game = await tx.selectFrom('league.games').select('id').where((eb) => eb.or([eb('home_season_team_id', '=', id), eb('away_season_team_id', '=', id)])).executeTakeFirst();
    if (game) throw new BadRequestException('This registration has scheduled games; resolve them before changing it');
  }
  async moveTeamRegistration(user: string, id: string, divisionId: string) { return this.mutation(() => this.db.transaction().execute(async (tx) => {
    const { team, season } = await this.draftTeamRegistration(user, id, tx);
    const division = await this.divisionForSeason(season.id, divisionId, tx);
    if (team.division_id === division.id) return team;
    await this.ensureDivisionRegistrationsEditable(tx, team.division_id);
    await this.ensureDivisionRegistrationsEditable(tx, division.id);
    await this.ensureNoGames(tx, id);
    const dates = await tx.selectFrom('league.seasons').select(sql<string | null>`start_date::text`.as('start_date')).where('id', '=', season.id).executeTakeFirstOrThrow();
    const players = await tx.selectFrom('league.rosters as r').innerJoin('league.players as p', 'p.id', 'r.player_id').select(['p.first_name', 'p.last_name', sql<string | null>`p.date_of_birth::text`.as('date_of_birth')]).where('r.season_team_id', '=', id).execute();
    for (const player of players) {
      try { if (division.min_age !== null || division.max_age !== null || player.date_of_birth) this.eligible(player.date_of_birth, dates.start_date, division.min_age, division.max_age); }
      catch (error) { if (error instanceof BadRequestException) throw new BadRequestException(`${player.first_name} ${player.last_name}: ${error.message}`); throw error; }
    }
    return tx.updateTable('league.season_teams').set({ division_id: division.id, updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
  })); }
  async removeTeamRegistration(user: string, id: string) { return this.db.transaction().execute(async (tx) => {
    const { team } = await this.draftTeamRegistration(user, id, tx);
    await logActivity(tx, await requireLeagueOwner(tx, team.league_id, user), user, 'team.unregistered', id);
    await this.ensureDivisionRegistrationsEditable(tx, team.division_id);
    await this.ensureNoGames(tx, id);
    const roster = await tx.selectFrom('league.rosters').select('id').where('season_team_id', '=', id).executeTakeFirst();
    if (roster) throw new BadRequestException('Remove or move roster players before removing this team registration');
    await tx.deleteFrom('league.season_teams').where('id', '=', id).execute();
    return team;
  }); }
  async removeRosterRegistration(user: string, id: string) { return this.db.transaction().execute(async (tx) => {
    const initial = await tx.selectFrom('league.rosters').selectAll().where('id', '=', id).executeTakeFirst();
    if (!initial) throw new NotFoundException();
    await this.playerLock(initial.player_id, tx);
    const season = await this.season(user, initial.season_id, tx, true);
    await logActivity(tx, await requireLeagueOwner(tx, season.league_id, user), user, 'roster.removed', id);
    if (season.status !== 'draft') throw new BadRequestException('Roster removal requires a draft season');
    const roster = await tx.selectFrom('league.rosters').selectAll().where('id', '=', id).executeTakeFirst();
    if (!roster || roster.player_id !== initial.player_id) throw new ConflictException('Roster changed; retry the removal');
    const stats = await tx.selectFrom('league.player_game_stats').select('id').where('roster_id', '=', id).executeTakeFirst();
    if (stats) throw new BadRequestException('This roster entry has game statistics and cannot be removed');
    await tx.deleteFrom('league.rosters').where('id', '=', id).execute();
    return roster;
  }); }
  async getSeasonTeam(user: string, id: string) {
    const row = await this.db.selectFrom('league.season_teams as st')
      .innerJoin('league.teams as t', 't.id', 'st.team_id')
      .innerJoin('league.seasons as s', 's.id', 'st.season_id')
      .innerJoin('league.leagues as l', 'l.id', 'st.league_id')
      .innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
      .innerJoin('league.divisions as d', 'd.id', 'st.division_id')
      .select(['st.id', 'st.team_id', 'st.division_id', 'd.name as division_name', 't.name as team_name', 't.abbreviation', 's.id as season_id', 's.name as season_name', 's.status as season_status', 'l.id as league_id', 'l.name as league_name', 'o.id as organization_id', 'o.suspended_at', 'o.archived_at as organization_archived_at'])
      .where('st.id', '=', id).where(canManage(user, 'o.id', false)).executeTakeFirst();
    const { organization_archived_at: _archived, ...registration } = requireActiveOrganization(row);
    return registration;
  }
  async roster(user: string, id: string, filters: RosterFilterDto = {}) {
    await this.seasonTeam(user, id);
    let query = this.db.selectFrom('league.rosters as r').innerJoin('league.players as p', 'p.id', 'r.player_id')
      .select(['r.id', 'r.player_id', 'r.jersey_number', 'p.first_name', 'p.last_name', 'p.position', sql<string | null>`p.date_of_birth::text`.as('date_of_birth'), this.requiresFork(user)]).where('r.season_team_id', '=', id);
    const search = filters.search?.trim();
    if (search) query = query.where(sql<string>`p.first_name || ' ' || p.last_name`, 'ilike', `%${search.replace(/[\\%_]/g, '\\$&')}%`);
    return query.orderBy('p.last_name').orderBy('p.first_name').orderBy('r.id').execute();
  }
  async players(user: string, organization: string, filters: RosterFilterDto = {}) {
    await this.org(user, organization);
    let query = this.db.selectFrom('league.players as p').innerJoin('league.organization_players as op', 'op.player_id', 'p.id').select(['p.id', 'p.first_name', 'p.last_name', 'p.position', sql<string | null>`p.date_of_birth::text`.as('date_of_birth'), this.requiresFork(user)]).where('op.organization_id', '=', organization);
    const search = filters.search?.trim();
    if (search) query = query.where(sql<string>`p.first_name || ' ' || p.last_name`, 'ilike', `%${search.replace(/[\\%_]/g, '\\$&')}%`);
    return query.orderBy('p.last_name').orderBy('p.first_name').orderBy('p.id').execute();
  }
  private playerValues(dto: PlayerDto) { return { first_name: this.name(dto.firstName), last_name: this.name(dto.lastName), date_of_birth: this.calendarDate(dto.dateOfBirth), position: dto.position?.trim() || null }; }
  async createPlayer(user: string, organization: string, dto: PlayerDto) { return this.db.transaction().execute(async (tx) => { await this.org(user, organization, tx); const player = await tx.insertInto('league.players').values({ ...this.playerValues(dto), user_id: null }).returning(['id', 'first_name', 'last_name', 'position', sql<string>`date_of_birth::text`.as('date_of_birth')]).executeTakeFirstOrThrow(); await tx.insertInto('league.organization_players').values({ organization_id: organization, player_id: player.id }).execute(); return player; }); }
  async forkPlayer(user: string, organization: string, id: string) { return this.db.transaction().execute(async (tx) => {
    await this.org(user, organization, tx);
    await this.playerLock(id, tx);
    const source = await tx.selectFrom('league.players as p').innerJoin('league.organization_players as op', 'op.player_id', 'p.id')
      .select(['p.first_name', 'p.last_name', 'p.position', sql<string | null>`p.date_of_birth::text`.as('date_of_birth')])
      .where('op.organization_id', '=', organization).where('op.processing_restricted_at','is',null).where('p.id', '=', id).executeTakeFirst();
    if (!source) throw new NotFoundException();
    const registrations = await tx.selectFrom('league.rosters as r').innerJoin('league.season_teams as st', 'st.id', 'r.season_team_id')
      .innerJoin('league.leagues as l', 'l.id', 'st.league_id').select(['r.id', 'r.season_id'])
      .where('r.player_id', '=', id).where('l.organization_id', '=', organization).orderBy('r.season_id').execute();
    for (const registration of registrations) await this.season(user, registration.season_id, tx, true);
    const copy = await tx.insertInto('league.players').values({ ...source, user_id: null })
      .returning(['id', 'first_name', 'last_name', 'position', sql<string | null>`date_of_birth::text`.as('date_of_birth')]).executeTakeFirstOrThrow();
    await tx.insertInto('league.organization_players').values({ organization_id: organization, player_id: copy.id }).execute();
    if (registrations.length) await tx.updateTable('league.rosters').set({ player_id: copy.id, updated_at: new Date() })
      .where('id', 'in', registrations.map((registration) => registration.id)).where('player_id', '=', id).execute();
    await tx.updateTable('league.publication_consents').set({player_id:copy.id})
      .where('organization_id','=',organization).where('player_id','=',id).execute();
    await tx.updateTable('auth.privacy_requests').set({player_id:copy.id})
      .where('organization_id','=',organization).where('player_id','=',id).execute();
    await tx.deleteFrom('league.organization_players').where('organization_id', '=', organization).where('player_id', '=', id).execute();
    return { ...copy, requires_fork: false };
  }); }
  async editPlayer(user: string, id: string, dto: UpdatePlayerDto) { return this.db.transaction().execute(async (tx) => {
    await this.playerLock(id, tx);
    // An edit changes every linked organization, even when one owner has several.
    const owned = await tx.selectFrom('league.organization_players as op').innerJoin('league.organizations as o', 'o.id', 'op.organization_id')
      .select(['o.owner_user_id', 'o.archived_at', 'o.suspended_at', 'op.processing_restricted_at']).where('op.player_id', '=', id).where(canManage(user))
      .orderBy('o.id').forShare('o').execute();
    if (!owned.length || (owned.length > 1 && owned.some((org) => org.owner_user_id !== user))) throw new NotFoundException();
    for (const org of owned) {
      if (org.processing_restricted_at) throw new ConflictException('This player is under a privacy restriction.');
      ensureOrganizationVisible(org.archived_at);
      ensureNotSuspended(org.suspended_at);
    }
    ensureNotArchived(...owned.map((org) => org.archived_at));
    const other = await tx.selectFrom('league.organization_players as op').innerJoin('league.organizations as o', 'o.id', 'op.organization_id').select('op.player_id').where('op.player_id', '=', id).where(sql<boolean>`not ${canManage(user)}`).executeTakeFirst();
    if (other) throw new NotFoundException();
    const registrations = await tx.selectFrom('league.rosters').select('season_id').where('player_id', '=', id).orderBy('season_id').execute();
    for (const row of registrations) await tx.selectFrom('league.seasons').select('id').where('id', '=', row.season_id).forUpdate().executeTakeFirstOrThrow();
    const current = await tx.selectFrom('league.players').select(['first_name', 'last_name', 'position', sql<string | null>`date_of_birth::text`.as('date_of_birth')]).where('id', '=', id).executeTakeFirstOrThrow();
    const values = { first_name: dto.firstName === undefined ? current.first_name : this.name(dto.firstName), last_name: dto.lastName === undefined ? current.last_name : this.name(dto.lastName), date_of_birth: dto.dateOfBirth === undefined ? current.date_of_birth : this.calendarDate(dto.dateOfBirth), position: dto.position === undefined ? current.position : dto.position?.trim() || null };
    await this.checkRegistrations(tx, { playerId: id }, { birth: values.date_of_birth });
    return tx.updateTable('league.players').set({ ...values, updated_at: new Date() }).where('id', '=', id).returning(['id', 'first_name', 'last_name', 'position', sql<string>`date_of_birth::text`.as('date_of_birth')]).executeTakeFirstOrThrow();
  }); }
  async addPlayer(user: string, id: string, dto: RosterDto) { return this.mutation(() => this.db.transaction().execute(async (tx) => {
    await this.playerLock(dto.playerId, tx);
    const st = await this.seasonTeam(user, id, tx); const season = await this.season(user, st.season_id, tx, true); this.editable(season.status);
    const league = await this.league(user, season.league_id, tx);
    const player = await tx.selectFrom('league.players as p').innerJoin('league.organization_players as op', 'op.player_id', 'p.id').select(sql<string | null>`p.date_of_birth::text`.as('date_of_birth')).where('p.id', '=', dto.playerId).where('op.organization_id', '=', league.organization_id).where('op.processing_restricted_at','is',null).executeTakeFirst();
    if (!player) throw new NotFoundException();
    const division = await this.divisionForSeason(season.id, st.division_id, tx);
    const dates = await tx.selectFrom('league.seasons').select(sql<string | null>`start_date::text`.as('start_date')).where('id', '=', season.id).executeTakeFirstOrThrow();
    this.eligible(player.date_of_birth, dates.start_date, division.min_age, division.max_age);
    return tx.insertInto('league.rosters').values({ player_id: dto.playerId, season_id: season.id, season_team_id: id, jersey_number: dto.jerseyNumber ?? null, status: 'active' }).returningAll().executeTakeFirstOrThrow();
  })); }
  async editJersey(user: string, rosterId: string, dto: JerseyDto) { return this.mutation(() => this.db.transaction().execute(async (tx) => {
    const initial = await tx.selectFrom('league.rosters').selectAll().where('id', '=', rosterId).executeTakeFirst(); if (!initial) throw new NotFoundException();
    await this.playerLock(initial.player_id, tx);
    const season = await this.season(user, initial.season_id, tx, true); this.editable(season.status);
    const roster = await tx.selectFrom('league.rosters').selectAll().where('id', '=', rosterId).executeTakeFirstOrThrow();
    if (roster.player_id !== initial.player_id) throw new ConflictException('Roster changed; retry the update');
    if (dto.seasonTeamId && dto.seasonTeamId !== roster.season_team_id) {
      if (season.status !== 'draft') throw new BadRequestException('Roster transfers require a draft season');
      const target = await this.seasonTeam(user, dto.seasonTeamId, tx); if (target.season_id !== season.id) throw new NotFoundException();
      const division = await this.divisionForSeason(season.id, target.division_id, tx);
      const dates = await tx.selectFrom('league.seasons').select(sql<string | null>`start_date::text`.as('start_date')).where('id', '=', season.id).executeTakeFirstOrThrow();
      const player = await tx.selectFrom('league.players').select(sql<string | null>`date_of_birth::text`.as('date_of_birth')).where('id', '=', roster.player_id).executeTakeFirstOrThrow();
      this.eligible(player.date_of_birth, dates.start_date, division.min_age, division.max_age);
    }
    return tx.updateTable('league.rosters').set({ season_team_id: dto.seasonTeamId ?? roster.season_team_id, jersey_number: dto.jerseyNumber === undefined ? roster.jersey_number : dto.jerseyNumber, updated_at: new Date() }).where('id', '=', rosterId).returningAll().executeTakeFirstOrThrow();
  })); }
  async venues(user: string, league: string) { await this.league(user, league); return this.db.selectFrom('league.venues').selectAll().where('league_id', '=', league).orderBy('name').execute(); }
  async createVenue(user: string, league: string, dto: VenueDto) { return this.db.transaction().execute(async (tx) => {
    await this.league(user, league, tx);
    return tx.insertInto('league.venues').values({ league_id: league, name: this.name(dto.name), address: dto.address?.trim() || null }).returningAll().executeTakeFirstOrThrow();
  }); }
  async organizationVenues(user: string, organization: string, filters: OrganizationVenueFilterDto = {}) {
    await this.org(user, organization);
    if (filters.leagueId) { const league = await this.league(user, filters.leagueId); if (league.organization_id !== organization) throw new NotFoundException(); }
    let query = this.db.selectFrom('league.venues as v').innerJoin('league.leagues as l', 'l.id', 'v.league_id').selectAll('v').select('l.name as league_name').where('l.organization_id', '=', organization).where('l.archived_at', 'is', null);
    if (filters.leagueId) query = query.where('v.league_id', '=', filters.leagueId);
    const search = filters.search?.trim();
    if (search) query = query.where('v.name', 'ilike', `%${search.replace(/[\\%_]/g, '\\$&')}%`);
    return query.orderBy('v.name').orderBy('v.id').execute();
  }
  async editVenue(user: string, id: string, dto: VenueDto) { return this.db.transaction().execute(async (tx) => {
    await this.venue(user, id, tx);
    return tx.updateTable('league.venues').set({ name: this.name(dto.name), address: dto.address?.trim() || null, updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
  }); }
  async games(user: string, season: string, divisionId?: string) { await this.season(user, season); const division = await this.divisionForSeason(season, divisionId); return this.db.selectFrom('league.games as g').leftJoin('league.season_teams as h', 'h.id', 'g.home_season_team_id').leftJoin('league.teams as ht', 'ht.id', 'h.team_id').leftJoin('league.season_teams as a', 'a.id', 'g.away_season_team_id').leftJoin('league.teams as at', 'at.id', 'a.team_id').leftJoin('league.venues as v', 'v.id', 'g.venue_id').selectAll('g').select(['ht.name as home_name', 'at.name as away_name', 'v.name as venue_name']).select(liveColumns).where('g.season_id', '=', season).where('g.division_id', '=', division.id).orderBy('g.scheduled_at', 'asc').execute().then((rows) => labelPending(this.db, rows)); }
  async filteredGames(user: string, id: string, filters: GameFilterDto) {
    const season = await this.season(user, id);
    if (filters.scope === 'season' && filters.divisionId) throw new BadRequestException('Choose either season scope or a division');
    const division = filters.scope === 'season' ? null : await this.divisionForSeason(id, filters.divisionId);
    if (filters.teamId) { const team = await this.db.selectFrom('league.season_teams').select('id').where('id', '=', filters.teamId).where('season_id', '=', id).executeTakeFirst(); if (!team) throw new NotFoundException(); }
    if (filters.venueId) { const venue = await this.db.selectFrom('league.venues').select('id').where('id', '=', filters.venueId).where('league_id', '=', season.league_id).executeTakeFirst(); if (!venue) throw new NotFoundException(); }
    const date = (value?: string) => { if (!value) return undefined; if (!/(Z|[+-]\d\d:\d\d)$/.test(value) || Number.isNaN(Date.parse(value))) throw new BadRequestException('Date filters must include a timezone'); return new Date(value); };
    const from = date(filters.from); const to = date(filters.to);
    if (from && to && from >= to) throw new BadRequestException('Invalid date range');
    let query = this.db.selectFrom('league.games as g').innerJoin('league.divisions as d', 'd.id', 'g.division_id').leftJoin('league.season_teams as h', 'h.id', 'g.home_season_team_id').leftJoin('league.teams as ht', 'ht.id', 'h.team_id').leftJoin('league.season_teams as a', 'a.id', 'g.away_season_team_id').leftJoin('league.teams as at', 'at.id', 'a.team_id').leftJoin('league.venues as v', 'v.id', 'g.venue_id').selectAll('g').select(['ht.name as home_name', 'at.name as away_name', 'v.name as venue_name', 'd.name as division_name']).select(liveColumns).where('g.season_id', '=', id);
    if (division) query = query.where('g.division_id', '=', division.id);
    // Live games stay with the scheduled games until they are final.
    if (filters.status) query = query.where('g.status', 'in', filters.status === 'scheduled' ? ['scheduled', 'live'] : ['completed']);
    if (filters.teamId) { const teamId = filters.teamId; query = query.where((eb) => eb.or([eb('g.home_season_team_id', '=', teamId), eb('g.away_season_team_id', '=', teamId)])); }
    if (filters.venueId) query = query.where('g.venue_id', '=', filters.venueId);
    if (from) query = query.where('g.scheduled_at', '>=', from);
    if (to) query = query.where('g.scheduled_at', '<', to);
    const search = filters.search?.trim();
    if (search) { const pattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`; query = query.where((eb) => eb.or([eb('ht.name', 'ilike', pattern), eb('at.name', 'ilike', pattern), eb('v.name', 'ilike', pattern)])); }
    const count = await query.clearSelect().select(({ fn }) => fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
    const meta = paginationMeta(Number(count.total), filters.page ?? 1, filters.pageSize ?? 10);
    const items = await labelPending(this.db, await query.orderBy('g.scheduled_at', filters.sort ?? 'asc').orderBy('g.id', 'asc').limit(meta.pageSize).offset((meta.page - 1) * meta.pageSize).execute());
    return { items, ...meta };
  }
  // A fixed side list keeps a generated game's teams, including sides still waiting for an earlier playoff game.
  private async gameValues(user: string, season: { id: string; league_id: string }, dto: GameDto, tx: Database, fixed?: { division_id: string; home: string | null; away: string | null }) {
    if (!fixed && (!dto.homeTeamId || !dto.awayTeamId)) throw new BadRequestException('Choose a home team and an away team');
    if (!fixed && dto.homeTeamId === dto.awayTeamId) throw new BadRequestException('Teams must differ');
    if (!/(Z|[+-]\d\d:\d\d)$/.test(dto.scheduledAt) || Number.isNaN(Date.parse(dto.scheduledAt))) throw new BadRequestException('A date and time with timezone is required');
    if (dto.venueId) { const venue = await tx.selectFrom('league.venues').select('id').where('id', '=', dto.venueId).where('league_id', '=', season.league_id).executeTakeFirst(); if (!venue) throw new NotFoundException(); }
    if (fixed) return { division_id: fixed.division_id, home_season_team_id: fixed.home, away_season_team_id: fixed.away, scheduled_at: new Date(dto.scheduledAt), venue_id: dto.venueId ?? null };
    const teams = await tx.selectFrom('league.season_teams').select(['id', 'division_id']).where('season_id', '=', season.id).where('id', 'in', [dto.homeTeamId!, dto.awayTeamId!]).execute();
    if (teams.length !== 2) throw new NotFoundException();
    if (teams[0].division_id !== teams[1].division_id) throw new BadRequestException('Teams must belong to the same division');
    return { division_id: teams[0].division_id, home_season_team_id: dto.homeTeamId! as string | null, away_season_team_id: dto.awayTeamId! as string | null, scheduled_at: new Date(dto.scheduledAt), venue_id: dto.venueId ?? null };
  }
  private async checkPreliminaryChanges(tx: Database, divisions: string[]) {
    const playoff = await tx.selectFrom('league.games').select('id')
      .where('division_id', 'in', divisions).where('stage', '!=', 'preliminary').executeTakeFirst();
    if (playoff) throw new BadRequestException('Remove the playoff bracket before adding preliminary games or changing their teams.');
  }
  async createGame(user: string, id: string, dto: GameDto) { return this.db.transaction().execute(async (tx) => { const season = await this.season(user, id, tx, true); this.editable(season.status); await this.scheduleLock(season.league_id, tx); const values = await this.gameValues(user, season, dto, tx); await this.checkPreliminaryChanges(tx, [values.division_id]); return tx.insertInto('league.games').values({ season_id: id, ...values, duration_minutes: dto.durationMinutes ?? null, home_score: null, away_score: null }).returningAll().executeTakeFirstOrThrow(); }); }
  async editGame(user: string, id: string, dto: GameDto) { return this.db.transaction().execute(async (tx) => {
    const initial = await tx.selectFrom('league.games').select(['season_id']).where('id', '=', id).executeTakeFirst(); if (!initial) throw new NotFoundException();
    const season = await this.season(user, initial.season_id, tx, true); this.editable(season.status); await this.scheduleLock(season.league_id, tx);
    const game = await tx.selectFrom('league.games').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    if (game.status !== 'scheduled') throw new BadRequestException(game.status === 'live' ? 'A live game cannot be rescheduled' : 'A completed game cannot be rescheduled');
    const pending = !game.home_season_team_id || !game.away_season_team_id;
    if (game.schedule_id && ((dto.homeTeamId ?? game.home_season_team_id) !== game.home_season_team_id || (dto.awayTeamId ?? game.away_season_team_id) !== game.away_season_team_id)) throw new BadRequestException('Generated game participants cannot be changed');
    const values = await this.gameValues(user, season, dto, tx, game.schedule_id || pending ? { division_id: game.division_id, home: game.home_season_team_id, away: game.away_season_team_id } : undefined);
    const duration = dto.durationMinutes ?? game.duration_minutes ?? 60;
    const scheduleChanged = (game.scheduled_at ? new Date(game.scheduled_at).getTime() : null) !== values.scheduled_at.getTime()
      || game.venue_id !== values.venue_id || (dto.durationMinutes !== undefined && game.duration_minutes !== dto.durationMinutes);
    const participantsChanged = game.home_season_team_id !== values.home_season_team_id || game.away_season_team_id !== values.away_season_team_id;
    if (!scheduleChanged && !participantsChanged) return game;
    if (participantsChanged) await this.checkPreliminaryChanges(tx, [game.division_id, values.division_id]);

    const start = values.scheduled_at.getTime();
    const end = start + duration * 60_000;
    const existing = await tx.selectFrom('league.games as g').innerJoin('league.seasons as s', 's.id', 'g.season_id')
      .select(['g.id', 'g.home_season_team_id', 'g.away_season_team_id', 'g.scheduled_at', 'g.venue_id', 'g.duration_minutes'])
      .where('s.league_id', '=', season.league_id).where('g.id', '!=', id).where('g.scheduled_at', 'is not', null)
      .where('g.scheduled_at', '<', new Date(end)).execute();
    const teams = [values.home_season_team_id, values.away_season_team_id].filter((team): team is string => !!team);
    for (const other of existing) {
      if (!other.scheduled_at || other.id === id) continue;
      const otherStart = new Date(other.scheduled_at).getTime();
      if (otherStart >= end || otherStart + (other.duration_minutes ?? duration) * 60_000 <= start) continue;
      if ((values.venue_id && values.venue_id === other.venue_id) || (other.home_season_team_id && teams.includes(other.home_season_team_id)) || (other.away_season_team_id && teams.includes(other.away_season_team_id))) {
        throw new BadRequestException('Game conflicts with another game at this venue or involving a team');
      }
    }
    // The round robin ends before the division's quarterfinals or semifinals start.
    const roundNames: Record<string, string> = { quarterfinal: 'quarterfinals', semifinal: 'semifinals' };
    if (game.stage === 'preliminary' || roundNames[game.stage]) {
      const others = await tx.selectFrom('league.games').select(['stage', 'scheduled_at', 'duration_minutes']).where('division_id', '=', game.division_id)
        .where('stage', 'in', game.stage === 'preliminary' ? ['quarterfinal', 'semifinal'] : ['preliminary']).where('scheduled_at', 'is not', null).execute();
      for (const other of others) {
        const otherStart = new Date(other.scheduled_at!).getTime();
        if (game.stage === 'preliminary' && end > otherStart) throw new BadRequestException(`Round-robin games must end before the ${roundNames[other.stage]} start`);
        if (game.stage !== 'preliminary' && start < otherStart + (other.duration_minutes ?? duration) * 60_000) throw new BadRequestException(`${game.stage === 'quarterfinal' ? 'Quarterfinals' : 'Semifinals'} must start after the round robin ends`);
      }
    }
    // Bracket order: a game waiting for an earlier playoff game starts after it ends, and that game ends before the games waiting for it.
    const sources = [game.home_source_game_id, game.away_source_game_id].filter((source): source is string => !!source);
    const linked = roundNames[game.stage] || sources.length ? await tx.selectFrom('league.games').select(['id', 'stage', 'scheduled_at', 'duration_minutes', 'home_source_game_id', 'away_source_game_id'])
      .where((eb) => eb.or([eb('home_source_game_id', '=', id), eb('away_source_game_id', '=', id), ...(sources.length ? [eb('id', 'in', sources)] : [])])).execute() : [];
    for (const other of linked) {
      if (!other.scheduled_at) continue;
      const otherStart = new Date(other.scheduled_at).getTime();
      const source = sources.includes(other.id);
      if (!source && other.home_source_game_id !== id && other.away_source_game_id !== id) continue;
      if (source && start < otherStart + (other.duration_minutes ?? duration) * 60_000) throw new BadRequestException(`This game must start after the ${other.stage} it waits for ends`);
      if (!source && end > otherStart) throw new BadRequestException(`This ${game.stage} must end before the playoff games that wait for its result`);
    }
    const updated = await tx.updateTable('league.games').set({ ...values, ...(scheduleChanged ? { duration_minutes: duration } : {}), updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
    if (scheduleChanged) await tx.insertInto('league.game_schedule_changes').values({
      game_id: id, changed_by_user_id: user, old_scheduled_at: game.scheduled_at, new_scheduled_at: values.scheduled_at,
      old_venue_id: game.venue_id, new_venue_id: values.venue_id, old_duration_minutes: game.duration_minutes, new_duration_minutes: duration,
    }).execute();
    return updated;
  }); }
  async scheduleHistory(user: string, id: string) {
    const game = await this.db.selectFrom('league.games').select('season_id').where('id', '=', id).executeTakeFirst();
    if (!game) throw new NotFoundException();
    await this.season(user, game.season_id);
    return this.db.selectFrom('league.game_schedule_changes as c')
      .leftJoin('league.venues as old_venue', 'old_venue.id', 'c.old_venue_id')
      .leftJoin('league.venues as new_venue', 'new_venue.id', 'c.new_venue_id')
      .select(['c.id', 'c.old_scheduled_at', 'c.new_scheduled_at', 'c.old_venue_id', 'c.new_venue_id', 'old_venue.name as old_venue_name', 'new_venue.name as new_venue_name', 'c.old_duration_minutes', 'c.new_duration_minutes', 'c.changed_at'])
      .where('c.game_id', '=', id).orderBy('c.changed_at', 'desc').orderBy('c.id', 'desc').execute();
  }
  private async preliminaryStandings(db: Database, seasonId: string, divisionId: string, proposed?: { game: Selectable<DB['league.games']>; score: ScoreDto }) {
    const teams = await db.selectFrom('league.season_teams as st').innerJoin('league.teams as t', 't.id', 'st.team_id').select(['st.id', 't.name']).where('st.season_id', '=', seasonId).where('st.division_id', '=', divisionId).execute();
    const games = await db.selectFrom('league.games').select(['id', 'home_season_team_id', 'away_season_team_id', 'home_score', 'away_score']).where('season_id', '=', seasonId).where('division_id', '=', divisionId).where('stage', '=', 'preliminary').where('status', '=', 'completed').where('home_score', 'is not', null).where('away_score', 'is not', null).execute();
    const results = games.filter((game) => game.id !== proposed?.game.id).map((game) => ({ homeId: game.home_season_team_id!, awayId: game.away_season_team_id!, homeScore: game.home_score!, awayScore: game.away_score! }));
    if (proposed) results.push({ homeId: proposed.game.home_season_team_id!, awayId: proposed.game.away_season_team_id!, homeScore: proposed.score.homeScore, awayScore: proposed.score.awayScore });
    return calculateStandings(teams, results);
  }
  // The first-round pairings the standings give for a bracket of four or eight, compared regardless of home and away or game order.
  private seededPairings(standings: { id: string }[], size: number) {
    const seeds = standings.slice(0, size).map((row) => row.id);
    if (seeds.length < size) return JSON.stringify(seeds);
    const order = bracketOrder(size);
    const pairs = Array.from({ length: size / 2 }, (_, index) => [seeds[order[index * 2] - 1], seeds[order[index * 2 + 1] - 1]].sort());
    return JSON.stringify(pairs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])));
  }
  // First-round games scheduled with the round robin take their teams from the final standings once every round-robin game is final.
  private async fillSeededGames(tx: Transaction<DB>, seasonId: string, divisionId: string) {
    const waiting = await tx.selectFrom('league.games').select(['id', 'home_seed', 'away_seed']).where('division_id', '=', divisionId).where('stage', 'in', ['quarterfinal', 'semifinal'])
      .where('home_season_team_id', 'is', null).where('home_seed', 'is not', null).where('away_seed', 'is not', null).execute();
    if (!waiting.length) return;
    const unplayed = await tx.selectFrom('league.games').select('id').where('division_id', '=', divisionId).where('stage', '=', 'preliminary').where('status', '!=', 'completed').executeTakeFirst();
    if (unplayed) return;
    const standings = await this.preliminaryStandings(tx, seasonId, divisionId);
    const needed = Math.max(...waiting.flatMap((game) => [game.home_seed!, game.away_seed!]));
    if (standings.length < needed) throw new BadRequestException(`Playoffs need at least ${needed} teams`);
    for (const seeded of waiting) {
      await tx.updateTable('league.games').set({ home_season_team_id: standings[seeded.home_seed! - 1].id, away_season_team_id: standings[seeded.away_seed! - 1].id, updated_at: new Date() })
        .where('id', '=', seeded.id).execute();
    }
  }
  private async writeGameResult(tx: Transaction<DB>, seasonId: string, game: Selectable<DB['league.games']>, dto: ScoreDto, forfeitingTeamId: string | null) {
    if (!game.home_season_team_id || !game.away_season_team_id) throw new BadRequestException('Both teams must be known before recording a result');
    if (dto.homeScore === dto.awayScore) throw new BadRequestException('Final scores cannot be tied');
    // Bracket games that take this quarterfinal's or semifinal's winner or loser.
    const bracketRound = game.stage === 'quarterfinal' || game.stage === 'semifinal';
    const roundName = game.stage === 'quarterfinal' ? 'Quarterfinal' : 'Semifinal';
    const dependents = bracketRound ? await tx.selectFrom('league.games').select(['id', 'status', 'home_source_game_id', 'home_source_outcome', 'away_source_game_id', 'away_source_outcome'])
      .where((eb) => eb.or([eb('home_source_game_id', '=', game.id), eb('away_source_game_id', '=', game.id)])).execute()
      .then((rows) => rows.filter((next) => next.home_source_game_id === game.id || next.away_source_game_id === game.id)) : [];
    if (game.stage === 'preliminary') {
      // Seeded first-round games still waiting for the standings can change freely; once filled, their pairings are fixed.
      const filled = await tx.selectFrom('league.games').select('stage').where('season_id', '=', seasonId).where('division_id', '=', game.division_id).where('stage', 'in', ['quarterfinal', 'semifinal'])
        .where('home_season_team_id', 'is not', null).execute();
      if (filled.length) {
        const size = filled.some((item) => item.stage === 'quarterfinal') ? 8 : 4;
        const before = await this.preliminaryStandings(tx, seasonId, game.division_id);
        const after = await this.preliminaryStandings(tx, seasonId, game.division_id, { game, score: dto });
        if (this.seededPairings(before, size) !== this.seededPairings(after, size)) throw new BadRequestException('Score would change existing playoff pairings');
      }
    } else if (bracketRound && game.status === 'completed' && game.home_score !== null && game.away_score !== null && (game.home_score > game.away_score) !== (dto.homeScore > dto.awayScore)) {
      // Waiting games follow a corrected winner until they are played; finals created from known winners cannot change.
      if (dependents.some((next) => next.status !== 'scheduled')) throw new BadRequestException(`${roundName} winner cannot change after the next playoff game is played`);
      if (dependents.length) {
        const stats = await tx.selectFrom('league.player_game_stats').select('id').where('game_id', 'in', dependents.map((next) => next.id)).executeTakeFirst();
        if (stats) throw new BadRequestException(`${roundName} winner cannot change after player statistics are recorded for the next game`);
      }
      // Next-round games created from already known winners keep their teams, so the winner is fixed once they exist.
      const nextStages = game.stage === 'quarterfinal' ? ['semifinal'] : ['final', 'third_place'];
      const next = await tx.selectFrom('league.games').select('id').where('season_id', '=', seasonId).where('division_id', '=', game.division_id).where('schedule_id', '=', game.schedule_id).where('stage', 'in', nextStages)
        .where('home_source_game_id', 'is', null).where('away_source_game_id', 'is', null).executeTakeFirst();
      if (next) throw new BadRequestException(`${roundName} winner cannot change after the next playoff game is created`);
    }
    const saved = await tx.updateTable('league.games').set({ home_score: dto.homeScore, away_score: dto.awayScore, forfeited_by_season_team_id: forfeitingTeamId, status: 'completed', updated_at: new Date() }).where('id', '=', game.id).returningAll().executeTakeFirstOrThrow();
    if (game.stage === 'preliminary') await this.fillSeededGames(tx, seasonId, game.division_id);
    // The winner and loser move into the games waiting for them.
    const winner = dto.homeScore > dto.awayScore ? game.home_season_team_id : game.away_season_team_id;
    const loser = winner === game.home_season_team_id ? game.away_season_team_id : game.home_season_team_id;
    for (const next of dependents) {
      const team = (source: string | null, outcome: string | null) => source === game.id ? { team: outcome === 'loser' ? loser : winner } : null;
      const home = team(next.home_source_game_id, next.home_source_outcome);
      const away = team(next.away_source_game_id, next.away_source_outcome);
      await tx.updateTable('league.games').set({ ...(home ? { home_season_team_id: home.team } : {}), ...(away ? { away_season_team_id: away.team } : {}), updated_at: new Date() }).where('id', '=', next.id).execute();
    }
    return saved;
  }
  // Live scoring finishes a game through the same result path as a manual score.
  recordGameResult(tx: Transaction<DB>, seasonId: string, game: Selectable<DB['league.games']>, dto: ScoreDto) {
    return this.writeGameResult(tx, seasonId, game, dto, null);
  }
  async score(user: string, id: string, dto: ScoreDto) { return this.db.transaction().execute(async (tx) => {
    const initial = await tx.selectFrom('league.games').select(['season_id']).where('id', '=', id).executeTakeFirst(); if (!initial) throw new NotFoundException();
    const season = await this.season(user, initial.season_id, tx, true);
    const game = await tx.selectFrom('league.games').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    if (season.status === 'draft' || (season.status === 'completed' && game.status !== 'completed')) throw new BadRequestException('Season is not active');
    const live = await tx.selectFrom('league.game_live_states').select('game_id').where('game_id', '=', id).executeTakeFirst();
    if (live) throw new BadRequestException('This game is scored live. Reopen it in the scorekeeper console to correct it.');
    await logLeagueActivity(tx, season.league_id, user, game.status === 'completed' ? 'score.corrected' : 'score.recorded', id);
    return this.writeGameResult(tx, season.id, game, dto, null);
  }); }
  async forfeit(user: string, id: string, dto: ForfeitDto) { return this.db.transaction().execute(async (tx) => {
    const initial = await tx.selectFrom('league.games').select('season_id').where('id', '=', id).executeTakeFirst();
    if (!initial) throw new NotFoundException();
    const season = await this.season(user, initial.season_id, tx, true);
    const game = await tx.selectFrom('league.games').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    if (season.status === 'draft' || (season.status === 'completed' && game.status !== 'completed')) throw new BadRequestException('Season is not active');
    if (game.status === 'completed' && !game.forfeited_by_season_team_id) throw new BadRequestException('A played result cannot be marked as a forfeit');
    const live = await tx.selectFrom('league.game_live_states').select('game_id').where('game_id', '=', id).executeTakeFirst();
    if (live) throw new BadRequestException('This game is scored live. Reopen it in the scorekeeper console to correct it.');
    if (!game.home_season_team_id || !game.away_season_team_id) throw new BadRequestException('Both teams must be known before recording a result');
    if (dto.forfeitingTeamId !== game.home_season_team_id && dto.forfeitingTeamId !== game.away_season_team_id) throw new BadRequestException('The forfeiting team must be a participant in this game');
    const stats = await tx.selectFrom('league.player_game_stats').select('id').where('game_id', '=', id).executeTakeFirst();
    if (stats) throw new BadRequestException('A game with player statistics cannot be marked as a forfeit');
    await logLeagueActivity(tx, season.league_id, user, 'game.forfeited', id);
    const homeForfeits = dto.forfeitingTeamId === game.home_season_team_id;
    return this.writeGameResult(tx, season.id, game, { homeScore: homeForfeits ? 0 : 20, awayScore: homeForfeits ? 20 : 0 }, dto.forfeitingTeamId);
  }); }
  async standings(user: string, season: string, divisionId?: string) {
    await this.season(user, season);
    const division = await this.divisionForSeason(season, divisionId);
    return this.preliminaryStandings(this.db, season, division.id);
  }
  // Season-wide summary for the Overview page: totals, the next and latest games, games that ended without a score,
  // registrations with short rosters, and each division's progress, standings and playoff stage.
  async dashboard(user: string, seasonId: string) {
    const season = await this.season(user, seasonId);
    const [divisions, registrations, venues, games] = await Promise.all([
      this.db.selectFrom('league.divisions as d').leftJoin('league.division_schedules as ds', 'ds.division_id', 'd.id')
        .select(['d.id', 'd.name', 'ds.id as schedule_id']).where('d.season_id', '=', seasonId).orderBy('d.created_at').orderBy('d.name').execute(),
      this.db.selectFrom('league.season_teams as st').innerJoin('league.teams as t', 't.id', 'st.team_id').innerJoin('league.divisions as d', 'd.id', 'st.division_id')
        .leftJoin('league.rosters as r', 'r.season_team_id', 'st.id')
        .select(['st.id', 'st.division_id', 't.name', 'd.name as division_name', sql<number>`count(r.id)::int`.as('players')])
        .where('st.season_id', '=', seasonId).groupBy(['st.id', 't.name', 'd.name']).orderBy('t.name').execute(),
      this.db.selectFrom('league.venues').select(sql<number>`count(*)::int`.as('count')).where('league_id', '=', season.league_id).executeTakeFirstOrThrow(),
      this.db.selectFrom('league.games as g').innerJoin('league.divisions as d', 'd.id', 'g.division_id')
        .leftJoin('league.season_teams as h', 'h.id', 'g.home_season_team_id').leftJoin('league.teams as ht', 'ht.id', 'h.team_id')
        .leftJoin('league.season_teams as a', 'a.id', 'g.away_season_team_id').leftJoin('league.teams as at', 'at.id', 'a.team_id')
        .leftJoin('league.venues as v', 'v.id', 'g.venue_id')
        .selectAll('g').select(['ht.name as home_name', 'at.name as away_name', 'v.name as venue_name', 'd.name as division_name']).select(liveColumns)
        .where('g.season_id', '=', seasonId).orderBy('g.scheduled_at', 'asc').orderBy('g.id').execute().then((rows) => labelPending(this.db, rows)),
    ]);
    const [standings, playerRows] = await Promise.all([
      Promise.all(divisions.map((division) => this.preliminaryStandings(this.db, seasonId, division.id))),
      this.db.selectFrom('league.player_game_stats as pgs').innerJoin('league.games as g', 'g.id', 'pgs.game_id').innerJoin('league.rosters as r', 'r.id', 'pgs.roster_id')
        .innerJoin('league.players as p', 'p.id', 'r.player_id').innerJoin('league.season_teams as st', 'st.id', 'r.season_team_id').innerJoin('league.teams as t', 't.id', 'st.team_id').innerJoin('league.divisions as d', 'd.id', 'st.division_id')
        .select(['r.id', 'p.first_name', 'p.last_name', 't.name as team_name', 'd.name as division_name', sql<number>`count(distinct pgs.game_id)::int`.as('games'),
          sql<number>`sum(pgs.points)::int`.as('points'), sql<number>`sum(pgs.rebounds)::int`.as('rebounds'), sql<number>`sum(pgs.assists)::int`.as('assists')])
        .where('g.season_id', '=', seasonId).where('g.status', '=', 'completed').groupBy(['r.id', 'p.first_name', 'p.last_name', 't.name', 'd.name']).execute(),
    ]);
    // The season's top five per-game scorers, rebounders and passers across all divisions.
    const leaders = Object.fromEntries((['points', 'rebounds', 'assists'] as const).map((key) => [key, playerRows
      .map((row) => ({ rosterId: row.id, name: `${row.first_name} ${row.last_name}`, teamName: row.team_name, divisionName: row.division_name, games: row.games, perGame: Math.round((row[key] / row.games) * 10) / 10 }))
      .filter((row) => row.perGame > 0).sort((a, b) => b.perGame - a.perGame || a.name.localeCompare(b.name)).slice(0, 5)]));
    const now = Date.now();
    const startsAt = (game: (typeof games)[number]) => game.scheduled_at ? new Date(game.scheduled_at).getTime() : null;
    const hasEnded = (game: (typeof games)[number]) => { const start = startsAt(game); return start !== null && start + (game.duration_minutes ?? 60) * 60_000 <= now; };
    const completed = games.filter((game) => game.status === 'completed');
    const awaiting = games.filter((game) => game.status === 'scheduled' && game.home_season_team_id && game.away_season_team_id && hasEnded(game));
    const shortRosters = registrations.filter((registration) => registration.players < 5);
    return {
      totals: { divisions: divisions.length, teams: registrations.length, players: registrations.reduce((sum, registration) => sum + registration.players, 0),
        venues: venues.count, games: games.length, completedGames: completed.length },
      live: games.filter((game) => game.status === 'live'),
      leaders,
      upcoming: games.filter((game) => game.status === 'scheduled' && (startsAt(game) ?? -1) >= now).slice(0, 6),
      awaitingResults: { count: awaiting.length, games: awaiting.slice(0, 5) },
      recent: [...completed].sort((a, b) => (startsAt(b) ?? 0) - (startsAt(a) ?? 0)).slice(0, 5),
      shortRosters: { count: shortRosters.length, teams: shortRosters.slice(0, 5).map((registration) => ({ seasonTeamId: registration.id, name: registration.name, divisionName: registration.division_name, players: registration.players })) },
      divisions: divisions.map((division, index) => {
        const divisionGames = games.filter((game) => game.division_id === division.id);
        const divisionTeams = registrations.filter((registration) => registration.division_id === division.id);
        return { id: division.id, name: division.name, teams: divisionTeams.length, players: divisionTeams.reduce((sum, registration) => sum + registration.players, 0),
          games: divisionGames.length, completedGames: divisionGames.filter((game) => game.status === 'completed').length,
          scheduled: !!division.schedule_id || divisionGames.length > 0, playoffs: this.playoffStatus(divisionGames), standings: standings[index] };
      }),
    };
  }
  // A division's playoff stage: waiting for the round robin, quarterfinals, semifinals, the championship, or complete with a champion.
  private playoffStatus<T extends { stage: string; status: string; home_name: string; away_name: string; home_score: number | null; away_score: number | null }>(games: T[]) {
    const playoffGames = games.filter((game) => game.stage !== 'preliminary');
    if (!playoffGames.length) return null;
    const championship = playoffGames.find((game) => game.stage === 'final');
    if (championship?.status === 'completed') {
      return { stage: 'complete' as const, nextGame: null, champion: championship.home_score! > championship.away_score! ? championship.home_name : championship.away_name };
    }
    const roundRobinLeft = games.some((game) => game.stage === 'preliminary' && game.status !== 'completed');
    const left = (stage: string) => playoffGames.some((game) => game.stage === stage && game.status !== 'completed');
    const stage = roundRobinLeft ? 'waiting' as const : left('quarterfinal') ? 'quarterfinals' as const : left('semifinal') ? 'semifinals' as const : 'final' as const;
    return { stage, nextGame: playoffGames.find((game) => game.status !== 'completed') ?? null, champion: null };
  }
}
