import { sql, type Kysely } from 'kysely';
import type { DB } from '../database/db';
import { permittedRosters } from '../public/player-publication';

type Scope = { audience: 'public' | 'shareable' } | { audience: 'internal'; organizationId: string };
type Filters = { divisionId?: string; seasonTeamId?: string; search?: string };

// Apply the same season-specific permissions to aggregates and individual score sheets.
// Internal use still respects organization-specific processing restrictions.
export function eligibleRosters(db: Kysely<DB>, scope: Scope) {
  if (scope.audience === 'internal') {
    return db.selectFrom('league.rosters as r')
      .innerJoin('league.organization_players as op', 'op.player_id', 'r.player_id')
      .where('op.organization_id', '=', scope.organizationId).where('op.processing_restricted_at', 'is', null)
      .select(['r.id as roster_id', 'r.season_id', sql<boolean>`true`.as('jersey_visible')]);
  }
  let grants = permittedRosters(db)
    .where(sql<boolean>`c.approved_fields @> array['name', 'stats']::text[]`);
  if (scope.audience === 'shareable') grants = grants.where('c.allow_downloads', '=', true);
  return grants.clearSelect().select(['r.id as roster_id', 'r.season_id',
    sql<boolean>`'jersey' = any(c.approved_fields)`.as('jersey_visible')]);
}

// Finalization writes a stat row for every appearance, even with no recorded events.
export async function playerStatistics(db: Kysely<DB>, seasonId: string, scope: Scope, filter: Filters) {
  let query = db.selectFrom('league.player_game_stats as pgs')
    .innerJoin('league.games as g', 'g.id', 'pgs.game_id')
    .innerJoin('league.game_live_states as ls', 'ls.game_id', 'g.id')
    .innerJoin('league.rosters as r', 'r.id', 'pgs.roster_id')
    .innerJoin(eligibleRosters(db, scope).as('allowed'), join => join
      .onRef('allowed.roster_id', '=', 'r.id').onRef('allowed.season_id', '=', 'g.season_id'))
    .innerJoin('league.players as p', 'p.id', 'r.player_id')
    .innerJoin('league.season_teams as st', 'st.id', 'r.season_team_id')
    .innerJoin('league.teams as t', 't.id', 'st.team_id')
    .innerJoin('league.divisions as d', 'd.id', 'g.division_id')
    .select(['r.id as roster_id', sql<number | null>`case when allowed.jersey_visible then r.jersey_number end`.as('jersey_number'),
      'p.first_name', 'p.last_name', 'st.id as season_team_id', 't.id as team_id', 't.name as team_name', 't.abbreviation',
      'd.name as division', sql<number>`count(distinct pgs.game_id)::int`.as('games'),
      sql<number>`sum(pgs.points)::int`.as('points'), sql<number>`sum(pgs.rebounds)::int`.as('rebounds'),
      sql<number>`sum(pgs.assists)::int`.as('assists'), sql<number>`sum(pgs.steals)::int`.as('steals'),
      sql<number>`sum(pgs.blocks)::int`.as('blocks'), sql<number>`sum(pgs.turnovers)::int`.as('turnovers'),
      sql<number>`sum(pgs.fouls)::int`.as('fouls')])
    .where('g.season_id', '=', seasonId).where('g.status', '=', 'completed')
    .where('g.forfeited_by_season_team_id', 'is', null)
    .where(sql<boolean>`r.season_team_id in (g.home_season_team_id, g.away_season_team_id)`)
    .groupBy(['r.id', 'r.jersey_number', 'allowed.jersey_visible', 'p.first_name', 'p.last_name', 'st.id', 't.id', 't.name', 't.abbreviation', 'd.name']);
  if (filter.divisionId) query = query.where('g.division_id', '=', filter.divisionId);
  if (filter.seasonTeamId) query = query.where('r.season_team_id', '=', filter.seasonTeamId);
  const search = filter.search?.trim();
  if (search) query = query.where(sql<boolean>`strpos(lower(p.first_name || ' ' || p.last_name), lower(${search})) > 0`);
  return (await query.execute()).map(row => {
    const totals = { points: row.points, rebounds: row.rebounds, assists: row.assists, steals: row.steals,
      blocks: row.blocks, turnovers: row.turnovers, fouls: row.fouls };
    return {
      division: row.division,
      player: { rosterId: row.roster_id, name: `${row.first_name} ${row.last_name}`, jersey: row.jersey_number },
      team: { id: row.season_team_id, teamId: row.team_id, name: row.team_name, abbreviation: row.abbreviation },
      games: row.games, totals,
      perGame: Object.fromEntries(Object.entries(totals).map(([key, value]) =>
        [key, Math.round((value / row.games) * 10) / 10])) as typeof totals,
    };
  }).sort((a, b) => b.perGame.points - a.perGame.points || a.player.name.localeCompare(b.player.name)
    || a.team.name.localeCompare(b.team.name) || a.player.rosterId.localeCompare(b.player.rosterId));
}
