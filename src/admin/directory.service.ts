import { Injectable, NotFoundException } from '@nestjs/common';
import { sql, type SelectQueryBuilder } from 'kysely';
import { DatabaseService } from '../database/database.service';
import { invitationStatus } from './invitations/ownership.service';
import type { Activity, Invites, Orgs, Page, Users } from './admin.dto';

const orgStatus = sql<string>`case when o.archived_at is not null then 'archived' when o.suspended_at is not null then 'suspended' else 'active' end`;
const orgCount = sql<number>`(select count(*)::int from league.organizations where owner_user_id=u.id)`;
const adminCount = sql<number>`(select count(*)::int from league.organization_members where user_id=u.id and role='admin')`;
const scoreCount = sql<number>`(select count(*)::int from league.league_members where user_id=u.id)`;
export const inviteFields = [
  'id',
  'email',
  'type',
  'organization_name as organizationName',
  'organization_id as organizationId',
  'created_at as createdAt',
  'expires_at as expiresAt',
  'delivery_status as deliveryStatus',
  invitationStatus.as('status'),
] as const;

async function paginate<D, T extends keyof D, O>(
  query: SelectQueryBuilder<D, T, O>,
  { page = 1, pageSize = 20 }: Page,
) {
  const [items, count] = await Promise.all([
    query
      .limit(pageSize)
      .offset((page - 1) * pageSize)
      .execute(),
    query
      .clearSelect()
      .clearOrderBy()
      .select(sql<number>`count(*)::int`.as('total'))
      .executeTakeFirstOrThrow(),
  ]);
  if (!('total' in count)) throw new Error('Missing pagination count');
  return { items, page, pageSize, total: count.total };
}
const search = (q: Page) => '%' + (q.search ?? '').trim().replace(/[\\%_]/g, '\\$&') + '%';

@Injectable()
export class DirectoryService {
  constructor(private store: DatabaseService) {}
  private get db() {
    return this.store.db;
  }
  async dashboard() {
    const [stats, orgs, invitations, activity] = await Promise.all([
      sql<Record<string, number>>`select count(*)::int as "totalOrganizations",
   count(*) filter(where archived_at is null and suspended_at is null)::int as "activeOrganizations",
   count(*) filter(where archived_at is null and suspended_at is not null)::int as "suspendedOrganizations",
   count(*) filter(where archived_at is not null)::int as "archivedOrganizations",
   (select count(*)::int from auth.users) as "totalUsers",
   (select count(*)::int from league.organization_invitations where ${invitationStatus}='pending') as "pendingInvitations",
   (select count(*)::int from league.leagues) as "totalLeagues",
   (select count(*)::int from league.seasons s join league.leagues l on l.id=s.league_id join league.organizations o on o.id=l.organization_id
    where s.status='active' and s.archived_at is null and l.archived_at is null and o.archived_at is null and o.suspended_at is null) as "activeSeasons",
   (select count(*)::int from auth.feedback where awaiting_operator and closed_at is null) as "feedbackAwaiting",
   (select count(*)::int from auth.error_events where resolved_at is null) as "openErrors"
   from league.organizations`.execute(this.db),
      this.organizations({ page: 1, pageSize: 5, sort: 'createdAt', order: 'desc' }),
      this.invitations({ page: 1, pageSize: 5, status: 'pending' }),
      this.activity({ page: 1, pageSize: 8 }),
    ]);
    return {
      ...stats.rows[0],
      recentOrganizations: orgs.items,
      invitations: invitations.items,
      activity: activity.items,
    };
  }
  private orgs() {
    return this.db
      .selectFrom('league.organizations as o')
      .innerJoin('auth.users as u', 'u.id', 'o.owner_user_id')
      .select([
        'o.id',
        'o.name',
        'o.created_at as createdAt',
        'o.suspended_at as suspendedAt',
        'o.suspension_reason as suspensionReason',
        'o.archived_at as archivedAt',
        'u.id as ownerId',
        'u.email as ownerEmail',
        'u.name as ownerName',
        orgStatus.as('status'),
        sql<number>`(select count(*)::int from league.leagues where organization_id=o.id)`.as('leagueCount'),
      ]);
  }
  organizations(q: Orgs) {
    let query = this.orgs();
    if (q.search)
      query = query.where((eb) =>
        eb.or([eb('o.name', 'ilike', search(q)), eb('u.email', 'ilike', search(q)), eb('u.name', 'ilike', search(q))]),
      );
    if (q.status) query = query.where(orgStatus, '=', q.status);
    return paginate(
      query.orderBy(q.sort === 'createdAt' ? 'o.created_at' : 'o.name', q.order ?? 'asc').orderBy('o.id'),
      q,
    );
  }
  async organization(id: string) {
    const row = await this.orgs()
      .where('o.id', '=', id)
      .select([
        sql<number>`(select count(*)::int from league.seasons s join league.leagues l on l.id=s.league_id where l.organization_id=o.id)`.as(
          'seasonCount',
        ),
        sql<number>`(select count(*)::int from league.teams t join league.leagues l on l.id=t.league_id where l.organization_id=o.id)`.as(
          'teamCount',
        ),
        sql<number>`(select count(*)::int from league.organization_players where organization_id=o.id)`.as(
          'playerCount',
        ),
      ])
      .executeTakeFirst();
    if (!row) throw new NotFoundException();
    return row;
  }
  async leagues(id: string) {
    const items = await this.db
      .selectFrom('league.leagues as l')
      .where('l.organization_id', '=', id)
      .select([
        'l.id',
        'l.name',
        sql<boolean>`l.published_at is not null`.as('published'),
        sql<number>`(select count(*)::int from league.seasons where league_id=l.id)`.as('seasonCount'),
      ])
      .orderBy('l.name')
      .execute();
    return { items };
  }
  async access(id: string) {
    const [org, transfer, scorekeepers, administrators] = await Promise.all([
      this.organization(id),
      this.db
        .selectFrom('league.organization_invitations')
        .select(inviteFields)
        .where('organization_id', '=', id)
        .where('type', '=', 'transfer')
        .where(invitationStatus, '=', 'pending')
        .executeTakeFirst(),
      this.db
        .selectFrom('league.league_members as m')
        .innerJoin('league.leagues as l', 'l.id', 'm.league_id')
        .innerJoin('auth.users as u', 'u.id', 'm.user_id')
        .where('l.organization_id', '=', id)
        .select(['l.id as leagueId', 'l.name as leagueName', 'u.id as userId', 'u.email', 'u.name'])
        .orderBy('l.name')
        .orderBy('u.email')
        .execute(),
      this.db
        .selectFrom('league.organization_members as m')
        .innerJoin('auth.users as u', 'u.id', 'm.user_id')
        .where('m.organization_id', '=', id)
        .where('m.role', '=', 'admin')
        .select(['u.id as userId', 'u.email', 'u.name'])
        .orderBy('u.email')
        .execute(),
    ]);
    return {
      administrators,
      owner: { id: org.ownerId, name: org.ownerName, email: org.ownerEmail },
      transfer: transfer ?? null,
      scorekeepers,
    };
  }
  private people() {
    return this.db
      .selectFrom('auth.users as u')
      .select([
        'u.id',
        'u.email',
        'u.name',
        'u.email_verified as emailVerified',
        'u.created_at as createdAt',
        orgCount.as('organizationCount'),
        adminCount.as('administratorCount'),
        scoreCount.as('scorekeeperCount'),
      ]);
  }
  users(q: Users) {
    let query = this.people();
    if (q.search)
      query = query.where((eb) => eb.or([eb('u.email', 'ilike', search(q)), eb('u.name', 'ilike', search(q))]));
    if (q.role) query = query.where(q.role === 'owner' ? orgCount : q.role === 'admin' ? adminCount : scoreCount, '>', 0);
    if (q.verified) query = query.where('u.email_verified', '=', q.verified === 'true');
    return paginate(query.orderBy('u.created_at', 'desc').orderBy('u.id'), q);
  }
  async user(id: string) {
    const [user, organizations, leagues, administrations] = await Promise.all([
      this.people().where('u.id', '=', id).executeTakeFirst(),
      this.db
        .selectFrom('league.organizations')
        .select(['id', 'name'])
        .where('owner_user_id', '=', id)
        .orderBy('name')
        .execute(),
      this.db
        .selectFrom('league.league_members as m')
        .innerJoin('league.leagues as l', 'l.id', 'm.league_id')
        .innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
        .where('m.user_id', '=', id)
        .select(['l.id', 'l.name', 'o.name as organizationName'])
        .orderBy('l.name')
        .execute(),
      this.db
        .selectFrom('league.organization_members as m')
        .innerJoin('league.organizations as o', 'o.id', 'm.organization_id')
        .where('m.user_id', '=', id)
        .where('m.role', '=', 'admin')
        .select(['o.id', 'o.name'])
        .orderBy('o.name')
        .execute(),
    ]);
    if (!user) throw new NotFoundException();
    return { ...user, organizations, leagues, administrations };
  }
  invitations(q: Invites) {
    let query = this.db.selectFrom('league.organization_invitations').select(inviteFields);
    if (q.type) query = query.where('type', '=', q.type);
    if (q.status) query = query.where(invitationStatus, '=', q.status);
    if (q.search)
      query = query.where((eb) =>
        eb.or([eb('organization_name', 'ilike', search(q)), eb('email', 'ilike', search(q))]),
      );
    return paginate(query.orderBy('created_at', 'desc').orderBy('id'), q);
  }
  activity(q: Activity) {
    let query = this.db
      .selectFrom('auth.admin_activity_logs')
      .select([
        'id',
        'action',
        'actor',
        'organization_id as organizationId',
        'organization_name as organizationName',
        'created_at as createdAt',
        'metadata',
      ]);
    if (q.organizationId) query = query.where('organization_id', '=', q.organizationId);
    if (q.action) query = query.where('action', '=', q.action);
    if (q.from) query = query.where('created_at', '>=', new Date(q.from));
    if (q.to) query = query.where('created_at', '<', new Date(Date.parse(q.to) + 86400000));
    if (q.search)
      query = query.where((eb) =>
        eb.or([
          eb('organization_name', 'ilike', search(q)),
          eb('actor', 'ilike', search(q)),
          eb('action', 'ilike', search(q)),
        ]),
      );
    return paginate(query.orderBy('created_at', 'desc').orderBy('id'), q);
  }
}
