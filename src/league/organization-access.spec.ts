import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Kysely, PostgresDialect } from 'kysely';
import type { Pool } from 'pg';
import type { AuthMailer } from '../auth/auth-mailer.service';
import type { RateLimitService } from '../common/rate-limit.service';
import type { SecurityEventsService } from '../common/security-events.service';
import type { DatabaseService } from '../database/database.service';
import type { DB } from '../database/db';
import { LeagueService } from './league.service';
import { LiveService } from './live.service';
import { ScheduleService } from './schedule.service';
import { ScorekeepersService } from './scorekeepers.service';

const suspended = { suspended_at: new Date() };
const denial = { status: 403, response: { code: 'ORGANIZATION_SUSPENDED', message: 'Organization suspended' } };
const keeper = { id: 'keeper', email: 'keeper@example.test', emailVerified: true };
const invitation = {
  id: 'invite', role: 'statistician', league_id: 'league', league_name: 'Summer', organization_name: 'Club',
  email: keeper.email, expires_at: new Date(Date.now() + 86_400_000), suspended_at: null,
};

// Compile the actual Kysely queries against a stub client. Never connect to PostgreSQL.
function setup(result: (sql: string) => object[]) {
  const queries: string[] = [];
  const client = {
    async query(sql: string) {
      queries.push(sql);
      const rows = result(sql);
      return { command: sql.split(' ')[0].toUpperCase(), rowCount: rows.length, rows };
    },
    release() {},
  };
  const pool = { connect: async () => client, end: async () => {} } as unknown as Pool;
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  const database = { db } as DatabaseService;
  const league = new LeagueService(database, { record: async () => {} } as unknown as SecurityEventsService);
  const scorekeepers = new ScorekeepersService(database, {} as AuthMailer, {} as RateLimitService);
  return { db, queries, league, scorekeepers, live: new LiveService(database, league), schedule: new ScheduleService(database) };
}

describe('organization access', () => {
  const previous = process.env.INVITE_ONLY;
  afterEach(() => {
    if (previous === undefined) delete process.env.INVITE_ONLY;
    else process.env.INVITE_ONLY = previous;
  });

  it('defaults to invite-only, keeps rename, and only allows legacy lifecycle operations when disabled', async () => {
    delete process.env.INVITE_ONLY;
    const { league, queries } = setup((sql) => sql.includes('"league"."organizations"') ? [{ name: 'Club', suspended_at: null, owner_user_id: 'owner' }]
      : sql.includes('"auth"."users"') ? [{ email: 'owner@example.test' }] : []);
    await expect(league.createOrganization('owner', { name: 'Club' })).rejects.toThrow(ForbiddenException);
    await expect(league.archiveOrganization('owner', 'org', true)).rejects.toThrow(ForbiddenException);
    await expect(league.archiveOrganization('owner', 'org', false)).rejects.toThrow(ForbiddenException);
    await expect(league.deleteOrganization('owner', 'org', { confirmName: 'Club' })).rejects.toThrow(ForbiddenException);
    expect(queries.some((sql) => /^(insert|delete|update)/.test(sql))).toBe(false);
    await expect(league.editOrganization('owner', 'org', { name: 'Club' })).resolves.toMatchObject({ name: 'Club' });
    process.env.INVITE_ONLY = 'false';
    await expect(league.createOrganization('owner', { name: 'Club' })).resolves.toMatchObject({ name: 'Club' });
    await expect(league.archiveOrganization('owner', 'org', true)).resolves.toMatchObject({ name: 'Club' });
    await expect(league.deleteOrganization('owner', 'org', { confirmName: 'Club' })).resolves.toEqual({ deleted: true });
    expect(queries.join(' ')).not.toMatch(/returning \*|select \*|suspension_reason|suspended_by_admin_id/);
  });

  it('checks suspension on direct reads, archive overrides, scheduling, live scoring and shared player edits', async () => {
    process.env.INVITE_ONLY = 'false';
    const { league, live, schedule, scorekeepers, queries } = setup((sql) => {
      if (!sql.includes('"suspended_at"')) return [];
      if (sql.includes('league.league_members m')) return [{ ...suspended, role: 'scorekeeper' }];
      return sql.includes('"organization_players"') ? [{ owner_user_id: 'owner', suspended_at: null }, { owner_user_id: 'owner', ...suspended }] : [suspended];
    });
    await expect(league.getSeasonTeam('owner', 'team')).rejects.toMatchObject(denial);
    await expect(league.archiveOrganization('owner', 'org', false)).rejects.toMatchObject(denial);
    await expect(league.deleteLeague('owner', 'league', { confirmName: 'Summer' })).rejects.toMatchObject(denial);
    await expect(league.editPlayer('owner', 'player', { firstName: 'New' })).rejects.toMatchObject(denial);
    await expect(schedule.status('owner', 'division')).rejects.toMatchObject(denial);
    await expect(schedule.seasonStatus('owner', 'season')).rejects.toMatchObject(denial);
    await expect(live.claim('keeper', 'game', 'device')).rejects.toMatchObject(denial);
    await expect(scorekeepers.list('owner', 'league')).rejects.toMatchObject(denial);
    expect(queries.join(' ')).toMatch(/from league\.league_members m where [^)]*for share/);
    expect(queries.join(' ')).toContain('for update of "g" for share of "o"');
    expect(queries.some((sql) => /^(insert|delete|update)/.test(sql))).toBe(false);
  });

  it('returns 404 for unrelated resources even when invite-only is enabled', async () => {
    process.env.INVITE_ONLY = 'true';
    const { league, live } = setup(() => []);
    await expect(league.archiveOrganization('other', 'org', true)).rejects.toThrow(NotFoundException);
    await expect(live.get('other', 'game')).rejects.toThrow(NotFoundException);
  });

  it('counts each suspended organization once and omits its leagues and games', async () => {
    const { scorekeepers } = setup(() => ['a', 'b'].map((id) => ({ ...suspended, id, organization_id: 'org' })));
    await expect(scorekeepers.scorekeeping('keeper')).resolves.toEqual({ leagues: [], games: [], suspendedCount: 1 });
  });

  it('lists suspended organizations for owners but only active leagues for scoring', async () => {
    const org = { id: 'org', name: 'Club', role: 'owner', archived_at: null, ...suspended };
    const active = { id: 'league', name: 'Summer', role: 'scorekeeper', organization_name: 'Other', time_zone: 'UTC' };
    const { league, scorekeepers, queries } = setup((sql) => {
      if (sql.includes(' union ')) return [
        { id: 'hidden', organization_id: org.id, ...suspended },
        { ...active, organization_id: 'other', suspended_at: null },
      ];
      return sql.includes('from "league"."organizations"') ? [org] : [];
    });
    await expect(league.organizations('owner')).resolves.toEqual([{ ...org, capabilities: { manageStaff: true, renameOrganization: true, publish: true, deletePermanently: true } }]);
    expect(queries[0]).toContain('select "id", "name", "archived_at", "suspended_at"');
    await expect(scorekeepers.scorekeeping('keeper')).resolves.toEqual({ leagues: [{ ...active, permissions: { score: true, clock: true, displays: true, reopen: false } }], games: [], suspendedCount: 1 });
  });

  it('reports a suspended invitation and checks again under lock before granting membership', async () => {
    const { scorekeepers, queries } = setup(() => [{ ...invitation, ...suspended, accountExists: true }]);
    await expect(scorekeepers.lookup('test')).resolves.toEqual({
      type: 'scorekeeper', role: 'statistician', leagueName: 'Summer', organizationName: 'Club', email: keeper.email, accountExists: true, status: 'suspended',
    });
    await expect(scorekeepers.accept(keeper, 'test')).rejects.toMatchObject(denial);
    await expect(scorekeepers.accept({ ...keeper, email: 'other@example.test' }, 'test')).rejects.toThrow(NotFoundException);
    expect(queries.join(' ')).toContain('for update of "i" for share of "l", "o"');
    expect(queries.some((sql) => sql.startsWith('insert'))).toBe(false);
  });

  it('joins the registration transaction without opening or committing another one', async () => {
    const { db, queries, scorekeepers } = setup(() => [invitation]);
    await db.transaction().execute(async (tx) => {
      await expect(scorekeepers.accept(keeper, 'test', tx)).resolves.toEqual({ role: 'statistician', leagueId: 'league', leagueName: 'Summer' });
      expect(queries).not.toContain('commit');
    });
    expect(queries.filter((sql) => sql === 'commit')).toHaveLength(1);
    expect(queries.join(' ')).toContain('insert into "league"."league_members"');
  });
});
