import { isAdmin } from './organization-access';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';

export const officialRoles = ['scorekeeper', 'statistician', 'timekeeper'] as const;
export type OfficialRole = typeof officialRoles[number];
export type LeagueRole = OfficialRole | 'owner' | 'admin';

export function permissionsFor(role: string | null) {
  if (role !== 'owner' && role !== 'admin' && !officialRoles.some(value => value === role)) throw new NotFoundException();
  return {
    score: role !== 'timekeeper',
    clock: role !== 'statistician',
    displays: role !== 'statistician',
    reopen: role === 'owner' || role === 'admin',
  };
}

export type Duty = keyof ReturnType<typeof permissionsFor>;

export function requireDuty(role: string | null, duty: Duty) {
  if (!permissionsFor(role)[duty]) throw new ForbiddenException('Your league role does not allow this action.');
}

// Keep membership stable through writes against a game in league l and organization o.
export function roleForGame(user: string, lock: boolean) {
  return sql<LeagueRole | null>`case when o.owner_user_id = ${user} then 'owner' when ${isAdmin(user, 'o.id', lock)} then 'admin' else
    (select m.role from league.league_members m where m.league_id=l.id and m.user_id=${user}
      ${lock ? sql`for share` : sql``}) end`.as('role');
}
