import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../database/db';
import { DatabaseService } from '../database/database.service';
import { requireActiveOrganization } from './league.service';
import { canManage, logActivity } from './organization-access';
import { compact, prepareImport } from './roster-import';
import type { ImportBody, ImportCommit, ImportReview, ImportSummary } from './roster-import.dto';

type Tx = Transaction<DB>;
type Scope = { id: string; organization: string; start: string | null; status: string };
type Entries = ReturnType<typeof prepareImport>['entries'];

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Field order must not depend on the JSON serializer. Bind every worksheet
// value and resolution, even when a change would yield the same row action.
function inputHash(user: string, season: string, body: ImportBody) {
  return digest([
    user,
    season,
    body.seasonTeamId,
    body.rows.map((r) => [
      r.row,
      r.team,
      r.division,
      r.firstName,
      r.lastName,
      r.dateOfBirth,
      r.position,
      r.jerseyNumber,
      r.seasonTeamId,
      r.playerId,
      r.createNew,
    ]),
  ]);
}
function refresh() {
  return new ConflictException(
    'Refresh the roster preview and resolve any outstanding rows before importing.',
  );
}

@Injectable()
export class RosterImportService {
  constructor(private readonly database: DatabaseService) {}

  async preview(user: string, id: string, body: ImportBody): Promise<ImportReview> {
    return this.database.db.transaction().execute(async (tx) => {
      const scope = await this.scope(tx, user, id);
      if (scope.status === 'completed') throw new BadRequestException('Completed seasons cannot be changed.');
      return (await this.review(tx, scope, body, inputHash(user, scope.id, body))).review;
    });
  }

  async commit(user: string, id: string, body: ImportCommit): Promise<ImportSummary> {
    try {
      return await this.database.db.transaction().execute(async (tx) => {
        const scope = await this.scope(tx, user, id);
        const input = inputHash(user, scope.id, body);
        const fingerprint = digest([input, body.revision]);

        // Player profiles are shared across an organization's seasons. Serialize
        // imports before checking receipts or looking for newly created matches.
        await sql`select pg_advisory_xact_lock(hashtextextended(${'roster-import:' + scope.organization},0))`.execute(
          tx,
        );
        const receipt = await tx
          .selectFrom('league.roster_imports')
          .selectAll()
          .where('id', '=', body.requestId)
          .executeTakeFirst();
        if (receipt) {
          if (
            receipt.actor_id !== user ||
            receipt.season_id !== scope.id ||
            receipt.fingerprint !== fingerprint
          )
            throw new ConflictException('This request ID was already used. Refresh the preview.');
          return { created: receipt.created, reused: receipt.reused, skipped: receipt.skipped };
        }

        await this.lockPlayers(tx, scope.organization, body);
        const locked = await this.scope(tx, user, scope.id, true);
        if (locked.status === 'completed') throw refresh();
        const { review, entries } = await this.review(tx, locked, body, input);
        if (
          review.revision !== body.revision ||
          review.rows.some((r) => r.action === 'error' || r.action === 'review')
        )
          throw refresh();

        const created = await this.register(tx, locked, entries);
        const counts = {
          created,
          reused: entries.length - created,
          skipped: review.rows.length - entries.length,
        };
        await tx
          .insertInto('league.roster_imports')
          .values({
            id: body.requestId,
            season_id: scope.id,
            actor_id: user,
            fingerprint,
            ...counts,
          })
          .execute();
        await logActivity(tx, scope.organization, user, 'roster.imported', body.requestId);
        return counts;
      });
    } catch (error) {
      // Concurrent edits/deletions can also be caught by the database constraints.
      if (
        error instanceof Error &&
        'code' in error &&
        ['23505', '23503', '40001', '40P01'].includes(String(error.code))
      )
        throw refresh();
      throw error;
    }
  }

  private async scope(tx: Tx, user: string, id: string, lock = false): Promise<Scope> {
    let query = tx
      .selectFrom('league.seasons as s')
      .innerJoin('league.leagues as l', 'l.id', 's.league_id')
      .innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
      .select([
        's.id',
        's.status',
        'o.id as organization',
        'o.suspended_at',
        's.archived_at',
        'l.archived_at as league_archived_at',
        'o.archived_at as organization_archived_at',
        sql<string | null>`s.start_date::text`.as('start'),
      ])
      .where('s.id', '=', id)
      .where(canManage(user))
      .forShare('o')
      .forShare('l');
    if (lock) query = query.forUpdate('s');
    const record = requireActiveOrganization(await query.executeTakeFirst());
    if (record.archived_at || record.league_archived_at || record.organization_archived_at)
      throw new ConflictException('Restore the archived season, league or organization before importing.');
    return { id: record.id, organization: record.organization, start: record.start, status: record.status };
  }

  // Same order as single-player registration, edits and privacy restrictions.
  // Limit advisory locks to real players belonging to this organization.
  private async lockPlayers(tx: Tx, organization: string, body: ImportBody) {
    const ids = body.rows.flatMap((r) => (r.playerId ? [r.playerId] : []));
    if (!ids.length) return;
    await tx
      .selectFrom('league.organization_players')
      .select(sql`pg_advisory_xact_lock(hashtextextended(player_id::text,0))`.as('locked'))
      .where('organization_id', '=', organization)
      .where('player_id', 'in', ids)
      .orderBy('player_id')
      .execute();
  }

  private async review(tx: Tx, scope: Scope, body: ImportBody, input: string) {
    const teams = await tx
      .selectFrom('league.season_teams as st')
      .innerJoin('league.teams as t', 't.id', 'st.team_id')
      .innerJoin('league.divisions as d', 'd.id', 'st.division_id')
      .select(['st.id', 't.name', 'd.name as division', 'd.min_age as minAge', 'd.max_age as maxAge'])
      .where('st.season_id', '=', scope.id)
      .orderBy('d.name')
      .orderBy('t.name')
      .orderBy('st.id')
      .forShare()
      .execute();
    // Narrow the directory before fetching birthdays. Let the in-memory NFC
    // comparison handle non-ASCII records independently of database locale.
    const names = [
      ...new Set(
        body.rows.map((r) => compact(r.firstName + r.lastName)).filter((name) => !name.includes('\0')),
      ),
    ];
    const players = await tx
      .selectFrom('league.organization_players as op')
      .innerJoin('league.players as p', 'p.id', 'op.player_id')
      .select([
        'p.id',
        'p.first_name as firstName',
        'p.last_name as lastName',
        sql<string | null>`p.date_of_birth::text`.as('dateOfBirth'),
        sql<boolean>`op.processing_restricted_at is not null or op.anonymized_at is not null`.as(
          'restricted',
        ),
      ])
      .where('op.organization_id', '=', scope.organization)
      .where(
        sql<boolean>`(octet_length(p.first_name || p.last_name) <> length(p.first_name || p.last_name)
        or lower(regexp_replace((p.first_name || p.last_name) collate "C", '[[:space:]]+', '', 'g'))
          = any(${names}::text[]))`,
      )
      .orderBy('p.id')
      .execute();
    const registrations = await tx
      .selectFrom('league.rosters')
      .select(['player_id as playerId', 'season_team_id as seasonTeamId', 'jersey_number as jerseyNumber'])
      .where('season_id', '=', scope.id)
      .execute();

    const plan = prepareImport(body, { start: scope.start, teams, players, registrations });
    const revision = digest([input, scope, teams, plan.rows]);
    return { review: { revision, teams: plan.teams, rows: plan.rows }, entries: plan.entries };
  }

  private async register(tx: Tx, scope: Scope, entries: Entries) {
    const players = [];
    const rosters = [];
    for (const entry of entries) {
      const id = entry.playerId ?? randomUUID();
      if (!entry.playerId)
        players.push({
          id,
          first_name: entry.firstName,
          last_name: entry.lastName,
          date_of_birth: entry.dateOfBirth,
          position: entry.position,
          user_id: null,
        });
      rosters.push({
        season_id: scope.id,
        season_team_id: entry.seasonTeamId,
        player_id: id,
        jersey_number: entry.jerseyNumber,
        status: 'active',
      });
    }
    if (players.length) {
      await tx.insertInto('league.players').values(players).execute();
      await tx
        .insertInto('league.organization_players')
        .values(
          players.map((p) => ({
            player_id: p.id,
            organization_id: scope.organization,
          })),
        )
        .execute();
    }
    if (rosters.length) await tx.insertInto('league.rosters').values(rosters).execute();
    return players.length;
  }
}
