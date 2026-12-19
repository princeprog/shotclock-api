import { ForbiddenException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../database/db';

type Tx = Transaction<DB>;
type OrgId = 'o.id' | 'league.organizations.id' | 'o_other.id';

// Hold membership through writes. Organization queries separately lock the organization
// so transfers and suspension cannot race a successful authorization check.
export function isAdmin(user: string, org: OrgId = 'o.id', lock = true) {
  return sql<boolean>`exists (select 1 from league.organization_members staff
    where staff.organization_id = ${sql.ref(org)} and staff.user_id = ${user} and staff.role = 'admin'
    ${lock ? sql`for share` : sql``})`;
}

export function canManage(user: string, org: OrgId = 'o.id', lock = true) {
  const owner = sql.ref(org.replace(/\.id$/, '.owner_user_id'));
  return sql<boolean>`(${owner} = ${user} or ${isAdmin(user, org, lock)})`;
}

export function capabilities(role: 'owner' | 'admin') {
  const owner = role === 'owner';
  return { manageStaff: owner, renameOrganization: owner, publish: owner, deletePermanently: owner };
}

export async function requireLeagueOwner(tx: Tx, league: string, user: string) {
  const org = await tx.selectFrom('league.leagues as l').innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
    .select('o.id').where('l.id', '=', league).where('o.owner_user_id', '=', user).forShare('o').executeTakeFirst();
  if (!org) throw new ForbiddenException('Only the organization owner can do this.');
  return org.id;
}

export async function logActivity(tx: Tx, organizationId: string, userId: string, action: string, recordId: string | null = null) {
  await tx.insertInto('league.organization_activity_logs').values({
    organization_id: organizationId, actor_id: userId, action, record_id: recordId,
  }).execute();
}

export async function logLeagueActivity(tx: Tx, leagueId: string, user: string, action: string, recordId: string) {
  const row = await tx.selectFrom('league.leagues').select('organization_id').where('id', '=', leagueId).executeTakeFirstOrThrow();
  await logActivity(tx, row.organization_id, user, action, recordId);
}

export async function logGameActivity(tx: Tx, gameId: string, user: string, action: string) {
  const row = await tx.selectFrom('league.games as g').innerJoin('league.seasons as s', 's.id', 'g.season_id')
    .innerJoin('league.leagues as l', 'l.id', 's.league_id').select('l.organization_id')
    .where('g.id', '=', gameId).executeTakeFirstOrThrow();
  await logActivity(tx, row.organization_id, user, action, gameId);
}
