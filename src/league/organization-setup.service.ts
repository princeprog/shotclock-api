import { canManage } from './organization-access';
import { ConflictException, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import { DatabaseService } from '../database/database.service';
import type { DB } from '../database/db';
import { ensureNotArchived } from '../common/request-scope';
import { requireActiveOrganization } from './league.service';
import { setupComplete, setupSteps, type SetupAction } from './organization-setup';

type Database = Kysely<DB> | Transaction<DB>;
type Organization = { id: string; name: string; setup_started_at: Date | null; setup_dismissed_at: Date | null; setup_completed_at: Date | null };

// Guided setup for a new owner. Progress is derived from the organization's first active league and its newest season.
@Injectable()
export class OrganizationSetupService {
  constructor(private readonly database: DatabaseService) {}
  private get db() { return this.database.db; }

  private async organization(user: string, id: string, db: Database = this.db) {
    let query = db.selectFrom('league.organizations')
      .select(['id', 'name', 'suspended_at', 'archived_at as organization_archived_at', 'setup_started_at', 'setup_dismissed_at', 'setup_completed_at'])
      .where('id', '=', id).where(canManage(user, 'league.organizations.id', db.isTransaction));
    if (db.isTransaction) query = query.forUpdate();
    const { organization_archived_at, ...row } = requireActiveOrganization(await query.executeTakeFirst());
    ensureNotArchived(organization_archived_at);
    return row;
  }

  private async snapshot(organization: Organization, db: Database = this.db) {
    const league = await db.selectFrom('league.leagues').select(['id', 'name', 'time_zone as timeZone'])
      .where('organization_id', '=', organization.id).where('archived_at', 'is', null)
      .orderBy('created_at').orderBy('id').limit(1).executeTakeFirst();
    const season = league ? await db.selectFrom('league.seasons').select(['id', 'name', 'status'])
      .where('league_id', '=', league.id).where('archived_at', 'is', null)
      .orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst() : undefined;
    const [counts, divisions, games] = await Promise.all([
      league ? db.selectFrom('league.leagues as l').where('l.id', '=', league.id).select([
        sql<number>`(select count(*)::int from league.venues v where v.league_id = l.id)`.as('venues'),
        sql<number>`(select count(*)::int from league.league_members m where m.league_id = l.id)
          + (select count(*)::int from league.invitations i where i.league_id = l.id and i.accepted_at is null and i.revoked_at is null and i.expires_at > now())`.as('officials'),
      ]).executeTakeFirstOrThrow() : { venues: 0, officials: 0 },
      season ? db.selectFrom('league.divisions as d').where('d.season_id', '=', season.id).select([
        'd.id', 'd.name',
        sql<number>`(select count(*)::int from league.season_teams st where st.division_id = d.id)`.as('teams'),
        sql<boolean>`(exists (select 1 from league.division_schedules ds where ds.division_id = d.id) or exists (select 1 from league.games g where g.division_id = d.id))`.as('scheduled'),
      ]).orderBy('d.created_at').orderBy('d.name').execute() : [],
      season ? db.selectFrom('league.games').select(sql<number>`count(*)::int`.as('count')).where('season_id', '=', season.id).executeTakeFirstOrThrow() : { count: 0 },
    ]);
    const steps = setupSteps({ started: !!organization.setup_started_at, league: !!league, season: !!season, venues: counts.venues, officials: counts.officials, divisions });
    return {
      organization: { id: organization.id, name: organization.name },
      state: { startedAt: organization.setup_started_at, dismissedAt: organization.setup_dismissed_at, completedAt: organization.setup_completed_at },
      league: league ?? null,
      season: season ?? null,
      venues: counts.venues,
      officials: counts.officials,
      games: games.count,
      divisions,
      steps,
    };
  }

  async setup(user: string, id: string) {
    return this.snapshot(await this.organization(user, id));
  }

  // Lock the organization so a completion check cannot race a concurrent change of ownership or suspension.
  async update(user: string, id: string, action: SetupAction) {
    return this.db.transaction().execute(async (tx) => {
      const organization = await this.organization(user, id, tx);
      const now = new Date();
      if (action === 'complete') {
        const current = await this.snapshot(organization, tx);
        if (!setupComplete(current.steps)) throw new ConflictException({ code: 'SETUP_INCOMPLETE', message: 'Finish every setup step first' });
      }
      const changes = {
        start: { setup_started_at: organization.setup_started_at ?? now },
        dismiss: { setup_dismissed_at: now },
        resume: { setup_dismissed_at: null },
        complete: { setup_completed_at: organization.setup_completed_at ?? now, setup_dismissed_at: null },
      }[action];
      const updated = await tx.updateTable('league.organizations').set(changes).where('id', '=', organization.id)
        .returning(['id', 'name', 'setup_started_at', 'setup_dismissed_at', 'setup_completed_at']).executeTakeFirstOrThrow();
      return this.snapshot(updated, tx);
    });
  }
}
