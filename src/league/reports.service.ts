import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { DatabaseService } from '../database/database.service';
import type { DB } from '../database/db';
import { labelPending } from './bracket';
import { liveScoreColumns, requireActiveOrganization } from './league.service';
import { liveSnapshot } from './live-snapshot';
import { canManage, logActivity } from './organization-access';
import { eligibleRosters, playerStatistics } from './player-statistics';
import type { PlayerStatsQuery, ScheduleQuery, ScoresheetQuery, StandingsQuery } from './reports.dto';
import { calculateStandings, type FinalGame, type StandingTeam } from './standings';

type Tx = Transaction<DB>;
type Subject = { seasonId: string } | { gameId: string };
type Forfeit = 'home' | 'away' | null;

function forfeitSide(forfeitedBy: string | null, home: string | null): Forfeit {
  return !forfeitedBy ? null : forfeitedBy === home ? 'home' : 'away';
}

const stages: Record<string, string> = {
  preliminary: 'Preliminary', quarterfinal: 'Quarterfinal', semifinal: 'Semifinal', final: 'Championship', third_place: 'Third place',
};

@Injectable()
export class ReportsService {
  constructor(private readonly database: DatabaseService) {}

  // Use one snapshot per request, so a result correction cannot change just part of a report.
  private generate<T>(user: string, subject: Subject, filters: StandingsQuery, read: (tx: Tx, organizationId: string) => Promise<T>) {
    return this.database.db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
      const seasonId = 'seasonId' in subject ? subject.seasonId
        : tx.selectFrom('league.games').select('season_id').where('id', '=', subject.gameId);
      const season = requireActiveOrganization(await tx.selectFrom('league.seasons as s')
        .innerJoin('league.leagues as l', 'l.id', 's.league_id')
        .innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
        .select(['s.id', 's.name as season', 's.status', 's.archived_at', 'l.name as league', 'l.time_zone',
          'l.published_at', 'l.slug', 'l.archived_at as league_archived_at', 'o.id as organizationId', 'o.suspended_at'])
        .where('s.id', '=', seasonId).where('o.archived_at', 'is', null)
        .where(canManage(user)).forShare('o').executeTakeFirst());
      if (filters.audience === 'shareable' && (!season.published_at || !season.slug || season.archived_at ||
        season.league_archived_at || !['active', 'completed'].includes(season.status))) {
        throw new ForbiddenException('Shareable reports require a published league and a visible active or completed season.');
      }
      if (filters.divisionId) {
        const division = await tx.selectFrom('league.divisions').select('id')
          .where('id', '=', filters.divisionId).where('season_id', '=', season.id).executeTakeFirst();
        if (!division) throw new NotFoundException();
      }
      const report = await read(tx, season.organizationId);
      if (filters.format) {
        await logActivity(tx, season.organizationId, user, 'report.exported', 'gameId' in subject ? subject.gameId : season.id);
      }
      return {
        league: season.league, season: season.season, timeZone: season.time_zone ?? 'UTC',
        generatedAt: new Date().toISOString(), audience: filters.audience, ...report,
      };
    });
  }

  schedule(user: string, seasonId: string, filters: ScheduleQuery) {
    return this.generate(user, { seasonId }, filters, async tx => {
      const from = filters.from ? new Date(filters.from) : undefined;
      const to = filters.to ? new Date(filters.to) : undefined;
      if ((from && !Number.isFinite(from.getTime())) || (to && !Number.isFinite(to.getTime())) || (from && to && from >= to)) {
        throw new BadRequestException('Invalid date range.');
      }
      let games = tx.selectFrom('league.games as g')
        .innerJoin('league.divisions as d', 'd.id', 'g.division_id')
        .leftJoin('league.season_teams as h', 'h.id', 'g.home_season_team_id')
        .leftJoin('league.teams as ht', 'ht.id', 'h.team_id')
        .leftJoin('league.season_teams as a', 'a.id', 'g.away_season_team_id')
        .leftJoin('league.teams as at', 'at.id', 'a.team_id')
        .leftJoin('league.venues as v', 'v.id', 'g.venue_id')
        .select(['d.name as division', 'ht.name as home_name', 'at.name as away_name', 'v.name as venue',
          'g.stage', 'g.scheduled_at', 'g.status', 'g.home_score', 'g.away_score', 'g.home_season_team_id',
          'g.forfeited_by_season_team_id', 'g.home_seed', 'g.away_seed', 'g.home_source_game_id',
          'g.home_source_outcome', 'g.away_source_game_id', 'g.away_source_outcome'])
        .select(liveScoreColumns).where('g.season_id', '=', seasonId);
      if (filters.divisionId) games = games.where('g.division_id', '=', filters.divisionId);
      if (filters.status) games = games.where('g.status', 'in', filters.status === 'scheduled' ? ['scheduled', 'live'] : ['completed']);
      if (from) games = games.where('g.scheduled_at', '>=', from);
      if (to) games = games.where('g.scheduled_at', '<', to);
      const labeled = await labelPending(tx, await games.orderBy('g.scheduled_at').orderBy('g.id').execute());
      return { rows: labeled.map(game => ({
        division: game.division, stage: stages[game.stage], home: game.home_name, away: game.away_name,
        venue: game.venue, scheduledAt: game.scheduled_at?.toISOString() ?? null, status: game.status,
        homeScore: game.status === 'live' ? game.live_home_score : game.home_score,
        awayScore: game.status === 'live' ? game.live_away_score : game.away_score,
        forfeit: forfeitSide(game.forfeited_by_season_team_id, game.home_season_team_id),
      })) };
    });
  }

  standings(user: string, seasonId: string, filters: StandingsQuery) {
    return this.generate(user, { seasonId }, filters, async tx => {
      let teams = tx.selectFrom('league.season_teams as st')
        .innerJoin('league.teams as t', 't.id', 'st.team_id')
        .innerJoin('league.divisions as d', 'd.id', 'st.division_id')
        .select(['st.id', 't.name', 'd.name as division', 'd.id as divisionId'])
        .where('st.season_id', '=', seasonId);
      let games = tx.selectFrom('league.games')
        .select(['division_id', 'home_season_team_id', 'away_season_team_id', 'home_score', 'away_score'])
        .where('season_id', '=', seasonId).where('stage', '=', 'preliminary').where('status', '=', 'completed');
      if (filters.divisionId) {
        teams = teams.where('st.division_id', '=', filters.divisionId);
        games = games.where('division_id', '=', filters.divisionId);
      }
      const divisions = new Map<string, { division: string; teams: StandingTeam[]; games: FinalGame[] }>();
      for (const { divisionId, division, id, name } of await teams.orderBy('d.name').orderBy('d.id').execute()) {
        if (!divisions.has(divisionId)) divisions.set(divisionId, { division, teams: [], games: [] });
        divisions.get(divisionId)!.teams.push({ id, name });
      }
      for (const game of await games.execute()) {
        if (!game.home_season_team_id || !game.away_season_team_id || game.home_score === null || game.away_score === null) continue;
        divisions.get(game.division_id)?.games.push({
          homeId: game.home_season_team_id, awayId: game.away_season_team_id, homeScore: game.home_score, awayScore: game.away_score,
        });
      }
      return { rows: [...divisions.values()].flatMap(group => calculateStandings(group.teams, group.games)
        .map((row, index) => {
          const played = row.wins + row.losses;
          return { division: group.division, rank: index + 1, team: row.name, games: played, wins: row.wins, losses: row.losses,
            winPct: played ? Math.round(row.wins * 1000 / played) / 10 : 0,
            pointsFor: row.pointsFor, pointsAgainst: row.pointsAgainst, pointDifference: row.pointDifference };
        })) };
    });
  }

  playerStats(user: string, seasonId: string, filters: PlayerStatsQuery) {
    return this.generate(user, { seasonId }, filters, async (tx, organizationId) => {
      if (filters.teamId) {
        let registration = tx.selectFrom('league.season_teams').select('id')
          .where('id', '=', filters.teamId).where('season_id', '=', seasonId);
        if (filters.divisionId) registration = registration.where('division_id', '=', filters.divisionId);
        if (!await registration.executeTakeFirst()) throw new NotFoundException();
      }
      const players = await playerStatistics(tx, seasonId, { audience: filters.audience, organizationId }, {
        divisionId: filters.divisionId, seasonTeamId: filters.teamId, search: filters.search,
      });
      return { rows: players.map(({ player, team, division, games, totals, perGame }) => ({
        name: player.name, jersey: player.jersey, division, team: team.name, games, totals, perGame,
      })) };
    });
  }

  scoresheet(user: string, gameId: string, filters: ScoresheetQuery) {
    return this.generate(user, { gameId }, filters, async (tx, organizationId) => {
      const game = await tx.selectFrom('league.games')
        .select(['status', 'season_id', 'home_season_team_id', 'forfeited_by_season_team_id'])
        .where('id', '=', gameId).executeTakeFirstOrThrow();
      if (game.status !== 'scheduled' && game.status !== 'completed') {
        throw new ConflictException('Scoresheets are available before tipoff or after the game is final.');
      }
      const snapshot = await liveSnapshot(tx, gameId, false);
      const forfeit = forfeitSide(game.forfeited_by_season_team_id, game.home_season_team_id);
      const pregame = game.status === 'scheduled';
      const liveScored = !pregame && snapshot.live && !forfeit;
      const showPlayers = liveScored || (pregame && filters.audience === 'internal');
      const rosterIds = [...snapshot.home.players, ...snapshot.away.players].map(p => p.rosterId);
      const allowed = showPlayers && rosterIds.length
        ? await tx.selectFrom(eligibleRosters(tx, { audience: filters.audience, organizationId }).as('visible'))
          .select(['roster_id', 'jersey_visible']).where('season_id', '=', game.season_id).where('roster_id', 'in', rosterIds).execute()
        : [];
      const visible = new Map(allowed.map(row => [row.roster_id, row.jersey_visible]));
      const side = (key: 'home' | 'away') => {
        const team = snapshot[key];
        const players = team.players
          .filter(p => visible.has(p.rosterId) && (filters.audience === 'internal' || p.participation === 'played'))
          .map(p => ({
            name: p.name, jersey: visible.get(p.rosterId) ? p.jersey : null, participation: p.participation,
            stats: liveScored && p.participation === 'played' ? {
              points: p.points, rebounds: p.rebounds, assists: p.assists, steals: p.steals,
              blocks: p.blocks, turnovers: p.turnovers, fouls: p.fouls,
            } : null,
          }));
        // Do not disclose hidden jersey ordering in a shareable sheet.
        if (filters.audience === 'shareable') players.sort((a, b) => a.name.localeCompare(b.name));
        return { name: team.name, score: snapshot.finalScore?.[key] ?? null, players };
      };
      const best = snapshot.bestPlayer;
      return {
        division: snapshot.divisionName, stage: stages[snapshot.stage], venue: snapshot.venueName,
        scheduledAt: snapshot.scheduledAt?.toISOString() ?? null,
        type: pregame ? 'pregame' as const : 'final' as const, home: side('home'), away: side('away'),
        forfeit, liveScored, ...snapshot.format, periodScores: liveScored ? snapshot.periodScores : [],
        bestPlayer: liveScored && best?.participation === 'played' && visible.has(best.rosterId) ? best.name : null,
      };
    });
  }
}
