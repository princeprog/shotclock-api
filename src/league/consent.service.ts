import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { DatabaseService } from '../database/database.service';
import type { DB } from '../database/db';
import { requireActiveOrganization } from './league.service';
import { canManage, logActivity } from './organization-access';
import { validateConsent, type RecordConsentDto } from './consent.dto';

type Tx = Transaction<DB>;
const today = sql<string>`(now() at time zone coalesce(l.time_zone, 'UTC'))::date::text`;

// Notify only games that could have a current audience. The stream also checks
// eligibility periodically for expiration and restrictions from other workflows.
async function notifyGames(tx: Tx, seasonId: string, playerId: string) {
  await sql`select pg_notify('game_live', g.id::text)
    from league.games g join league.rosters r on r.season_id = g.season_id
    where g.season_id = ${seasonId} and r.player_id = ${playerId}
      and r.season_team_id in (g.home_season_team_id, g.away_season_team_id)
      and g.status in ('live', 'completed')`.execute(tx);
}

@Injectable()
export class ConsentService {
  constructor(private readonly database: DatabaseService) {}

  private scope(tx: Tx, user: string) {
    return tx.selectFrom('league.seasons as s')
      .innerJoin('league.leagues as l', 'l.id', 's.league_id')
      .innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
      .select(['o.id as organizationId', 'o.suspended_at', 'l.id as leagueId', 's.id as seasonId'])
      .where(canManage(user)).where('o.archived_at', 'is', null)
      .where('l.archived_at', 'is', null).where('s.archived_at', 'is', null);
  }

  list(user: string, seasonId: string) {
    return this.database.db.transaction().execute(async (tx) => {
      const season = requireActiveOrganization(await this.scope(tx, user).select(today.as('today'))
        .where('s.id', '=', seasonId).executeTakeFirst());
      const players = await tx.selectFrom('league.rosters as r')
        .innerJoin('league.organization_players as op', 'op.player_id', 'r.player_id')
        .innerJoin('league.players as p', 'p.id', 'r.player_id')
        .innerJoin('league.season_teams as st', 'st.id', 'r.season_team_id')
        .innerJoin('league.teams as t', 't.id', 'st.team_id')
        .leftJoinLateral((eb) => eb.selectFrom('league.publication_consents as c')
          .select(['c.id', 'c.approved_fields', 'c.allow_downloads', 'c.authority', 'c.consent_date', 'c.expires_at', 'c.withdrawn_at', 'c.evidence_reference'])
          .whereRef('c.season_id', '=', 'r.season_id').whereRef('c.player_id', '=', 'r.player_id')
          .where('c.superseded_at', 'is', null)
          .orderBy('c.recorded_at', 'desc').orderBy('c.id').limit(1).as('latest'), join => join.onTrue())
        .where('op.organization_id', '=', season.organizationId).where('op.processing_restricted_at', 'is', null)
        .where('r.season_id', '=', seasonId)
        .select(['p.id as playerId', 't.name as team', 'latest.id as consentId', 'latest.approved_fields as approvedFields',
          sql<boolean>`latest.allow_downloads is true and latest.withdrawn_at is null and latest.expires_at > now()`.as('allowDownloads'),
          'latest.authority', 'latest.evidence_reference as evidenceReference', 'latest.expires_at as expiresAt',
          'latest.withdrawn_at as withdrawnAt', sql<string | null>`latest.consent_date::text`.as('consentDate'),
          sql<string>`p.first_name || ' ' || p.last_name`.as('name'),
          sql<boolean>`p.date_of_birth is null or p.date_of_birth > ${season.today}::date - interval '18 years'`.as('needsGuardian')])
        .orderBy('p.last_name').orderBy('p.first_name').orderBy('p.id').execute();
      return { today: season.today, players };
    });
  }

  record(user: string, seasonId: string, dto: RecordConsentDto) {
    return this.database.db.transaction().execute(async (tx) => {
      const row = await this.scope(tx, user)
        .innerJoin('league.rosters as r', 'r.season_id', 's.id')
        .innerJoin('league.organization_players as op', (join) => join
          .onRef('op.organization_id', '=', 'o.id').onRef('op.player_id', '=', 'r.player_id'))
        .innerJoin('league.players as p', 'p.id', 'r.player_id')
        .select([today.as('today'), sql<string | null>`p.date_of_birth::text`.as('birth')])
        .where('s.id', '=', seasonId).where('p.id', '=', dto.playerId)
        .where('op.processing_restricted_at', 'is', null)
        .forShare('o').forShare(['s', 'l', 'p', 'op']).forUpdate('r').executeTakeFirst();
      const { organizationId, leagueId, birth, today: localDate } = requireActiveOrganization(row);
      validateConsent(dto, birth, localDate);

      // Serialize renewals on the roster row. Never silently replace a current grant.
      const previous = await tx.selectFrom('league.publication_consents')
        .select(['id', 'expires_at']).where('season_id', '=', seasonId).where('player_id', '=', dto.playerId)
        .where('withdrawn_at', 'is', null).where('superseded_at', 'is', null).forUpdate().executeTakeFirst();
      if (previous) {
        if (previous.expires_at.getTime() > Date.now()) throw new ConflictException('Withdraw the current consent before recording a new one.');
        await tx.updateTable('league.publication_consents').set({ superseded_at: new Date() }).where('id', '=', previous.id).execute();
      }
      const grant = await tx.insertInto('league.publication_consents').values({
        organization_id: organizationId, league_id: leagueId, season_id: seasonId, player_id: dto.playerId,
        approved_fields: dto.approvedFields, allow_downloads: dto.allowDownloads === true,
        authority: dto.authority, evidence_reference: dto.evidenceReference,
        recorded_by: user, consent_date: dto.consentDate, expires_at: new Date(dto.expiresAt),
      }).returning(['id', 'allow_downloads as allowDownloads']).executeTakeFirstOrThrow();
      await logActivity(tx, organizationId, user, 'consent.recorded', dto.playerId);
      await notifyGames(tx, seasonId, dto.playerId);
      return grant;
    });
  }

  withdraw(user: string, id: string) {
    return this.database.db.transaction().execute(async (tx) => {
      const row = await this.scope(tx, user)
        .innerJoin('league.publication_consents as c', 'c.season_id', 's.id')
        .select('c.player_id as playerId').where('c.id', '=', id)
        .where('c.withdrawn_at', 'is', null).where('c.superseded_at', 'is', null)
        .forShare('o').forUpdate('c').executeTakeFirst();
      if (!row) throw new NotFoundException();
      const { organizationId, seasonId, playerId } = requireActiveOrganization(row);
      await tx.updateTable('league.publication_consents')
        .set({ withdrawn_by: user, withdrawn_at: new Date() }).where('id', '=', id).execute();
      await logActivity(tx, organizationId, user, 'consent.withdrawn', playerId);
      await notifyGames(tx, seasonId, playerId);
      return { withdrawn: true };
    });
  }
}
