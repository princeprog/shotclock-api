import { NotFoundException } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { DB } from '../database/db';
import { liveSnapshot } from '../league/live-snapshot';

type Snapshot = Awaited<ReturnType<typeof liveSnapshot>>;
type Forfeit = 'home' | 'away' | null;
type Grants = ReadonlyMap<string, readonly string[]>;

// The composite foreign keys tie each consent to its organization, league, season
// and player. Recheck age on the signed date in case a birth date was corrected.
export function permittedRosters(db: Kysely<DB>) {
  return db.selectFrom('league.publication_consents as c')
    .innerJoin('league.organization_players as op', join => join
      .onRef('op.organization_id', '=', 'c.organization_id').onRef('op.player_id', '=', 'c.player_id'))
    .innerJoin('league.rosters as r', join => join
      .onRef('r.season_id', '=', 'c.season_id').onRef('r.player_id', '=', 'c.player_id'))
    .innerJoin('league.players as p', 'p.id', 'r.player_id')
    .innerJoin('league.leagues as l', 'l.id', 'c.league_id')
    .where('op.processing_restricted_at', 'is', null)
    .where('c.withdrawn_at', 'is', null).where('c.superseded_at', 'is', null)
    .where('c.expires_at', '>', sql<Date>`statement_timestamp()`)
    .where(sql<boolean>`c.consent_date <= (now() at time zone coalesce(l.time_zone, 'UTC'))::date`)
    .where(sql<boolean>`(p.date_of_birth is null or p.date_of_birth <= c.consent_date)
      and (c.authority = 'guardian' or p.date_of_birth <= c.consent_date - interval '18 years')`)
    .select(['r.id as roster_id', 'r.season_id', 'r.season_team_id', 'c.id as consent_id', 'c.approved_fields']);
}

type Visibility = { fields: Map<string, string[]>; forfeit: Forfeit; signature: string };

// One batched check covers game pages, published and paired displays, and all
// connected games during a presence check. The signature never leaves the API.
export async function gameVisibility(db: Kysely<DB>, games: string[]) {
  const rows = await db.selectFrom('league.games as g')
    .leftJoin(permittedRosters(db).as('allowed'), join => join.onRef('allowed.season_id', '=', 'g.season_id')
      .on(sql<boolean>`allowed.season_team_id in (g.home_season_team_id, g.away_season_team_id)`))
    .select(['g.id', 'g.home_season_team_id', 'g.forfeited_by_season_team_id', 'allowed.roster_id',
      'allowed.consent_id', 'allowed.approved_fields'])
    .where('g.id', 'in', games).orderBy('allowed.roster_id').execute();
  const byGame = new Map<string, Visibility>();
  for (const row of rows) {
    let visibility = byGame.get(row.id);
    if (!visibility) {
      const forfeit = !row.forfeited_by_season_team_id ? null
        : row.forfeited_by_season_team_id === row.home_season_team_id ? 'home' : 'away';
      visibility = { fields: new Map(), forfeit, signature: forfeit ?? '' };
      byGame.set(row.id, visibility);
    }
    if (row.roster_id && row.approved_fields) {
      visibility.fields.set(row.roster_id, row.approved_fields);
      visibility.signature += ':' + row.consent_id;
    }
  }
  return byGame;
}

function approved(grants: Grants, rosterId: string, ...required: string[]) {
  const fields = grants.get(rosterId);
  return !!fields && required.every(field => fields.includes(field));
}

// Never recalculate team scores or period totals from the visible player rows.
export function publicGame(game: Snapshot, grants: Grants, forfeit: Forfeit) {
  const live = game.live && !forfeit && game.status !== 'scheduled';
  function line<T extends Snapshot['home']['players'][number]>(player: T) {
    if (!live || player.participation !== 'played' || !approved(grants, player.rosterId, 'name', 'stats')) return null;
    return { ...player, jersey: approved(grants, player.rosterId, 'jersey') ? player.jersey : null };
  }
  const side = (key: 'home' | 'away') => {
    const team = game[key];
    return {
      ...team, score: game.finalScore?.[key] ?? team.score,
      players: team.players.map(p => line(p)).filter(p => p !== null),
    };
  };
  return {
    gameId: game.gameId, status: game.status, version: game.version, stage: game.stage,
    scheduledAt: game.scheduledAt, leagueName: game.leagueName, seasonName: game.seasonName,
    divisionName: game.divisionName, venueName: game.venueName, timeZone: game.timeZone,
    seasonStatus: game.seasonStatus, format: game.format, period: game.period,
    timing: game.timing ? { ...game.timing, operator: null } : null, clock: game.clock, shotClock: game.shotClock,
    home: side('home'), away: side('away'), periodScores: game.periodScores, finalScore: game.finalScore,
    live, forfeit, scorer: null, bestPlayer: game.bestPlayer ? line(game.bestPlayer) : null,
    startedAt: game.startedAt, finishedAt: game.finishedAt, recordedPlays: game.recordedPlays,
    plays: live ? game.plays.map(play => {
      const named = play.rosterId && approved(grants, play.rosterId, 'name', 'stats', 'plays');
      // Sequence is sufficient for a public list key. Never forward a device's event ID.
      return {
        id: String(play.sequence), sequence: play.sequence, kind: play.kind, points: play.points,
        seasonTeamId: play.seasonTeamId, player: named ? play.player : null, rosterId: null,
        period: play.period, clockMs: play.clockMs, voided: play.voided,
      };
    }) : [],
  };
}

// Timekeepers also consume this team-only projection.
export function scoreboard(game: Snapshot) {
  const side = (key: 'home' | 'away') => {
    const team = game[key];
    return { name: team.name, score: game.finalScore?.[key] ?? team.score, teamFouls: team.teamFouls,
      inBonus: team.inBonus, timeouts: team.timeouts };
  };
  return { gameId: game.gameId, version: game.version, status: game.status, leagueName: game.leagueName, seasonName: game.seasonName,
    period: game.period, format: game.format, finalScore: game.finalScore, home: side('home'), away: side('away'),
    timing: game.timing ? { ...game.timing, operator: null } : null };
}

export function venueBoard(game: Snapshot, grants: Grants, forfeit: Forfeit) {
  const board = scoreboard(game);
  const players = (team: Snapshot['home']) => !game.live || forfeit || game.status === 'scheduled' ? [] : team.players
    .filter(p => p.jersey !== null && p.participation !== 'dnp' && (game.status === 'live' || p.participation === 'played')
      && approved(grants, p.rosterId, 'jersey', 'stats'))
    .map(p => ({ jersey: p.jersey, points: p.points, fouls: p.fouls }));
  return { ...board, home: { ...board.home, players: players(game.home) }, away: { ...board.away, players: players(game.away) } };
}

export async function spectatorViews(db: Kysely<DB>, gameId: string) {
  const snapshot = await liveSnapshot(db, gameId, false);
  const visibility = (await gameVisibility(db, [gameId])).get(snapshot.gameId);
  if (!visibility) throw new NotFoundException();
  const { fields, forfeit, signature } = visibility;
  return { game: publicGame(snapshot, fields, forfeit), board: venueBoard(snapshot, fields, forfeit), signature };
}
