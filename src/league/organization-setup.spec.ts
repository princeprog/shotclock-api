import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Kysely, PostgresDialect } from 'kysely';
import type { Pool } from 'pg';
import type { DatabaseService } from '../database/database.service';
import type { DB } from '../database/db';
import { setupComplete, setupSteps, type SetupProgress } from './organization-setup';
import { OrganizationSetupService } from './organization-setup.service';

const empty: SetupProgress = { started: false, league: false, season: false, venues: 0, officials: 0, divisions: [] };
const progress = (overrides: Partial<SetupProgress>) => ({ ...empty, ...overrides });
const doneKeys = (value: SetupProgress) => setupSteps(value).filter((step) => step.done).map((step) => step.key);
const unlockedKeys = (value: SetupProgress) => setupSteps(value).filter((step) => step.unlocked).map((step) => step.key);

describe('setup steps', () => {
  it('starts with only the organization and league steps open', () => {
    expect(doneKeys(empty)).toEqual([]);
    expect(unlockedKeys(empty)).toEqual(['organization', 'league']);
  });

  it('counts the organization step once setup starts or a league exists', () => {
    expect(doneKeys(progress({ started: true }))).toEqual(['organization']);
    expect(doneKeys(progress({ league: true }))).toEqual(['organization', 'league']);
    expect(unlockedKeys(progress({ league: true }))).toEqual(['organization', 'league', 'season', 'venues', 'officials']);
  });

  it('counts the season divisions and opens them once the season exists', () => {
    expect(unlockedKeys(progress({ league: true }))).not.toContain('divisions');
    const season = progress({ league: true, season: true, divisions: [{ teams: 0, scheduled: false }] });
    expect(doneKeys(season)).toEqual(['organization', 'league', 'season', 'divisions']);
    expect(doneKeys({ ...season, divisions: [] })).not.toContain('divisions');
  });

  it('needs two teams in a division and venues before scheduling', () => {
    const base = { league: true, season: true, divisions: [{ teams: 1, scheduled: false }] };
    expect(doneKeys(progress(base))).not.toContain('teams');
    const ready = progress({ ...base, divisions: [{ teams: 2, scheduled: false }, { teams: 0, scheduled: false }] });
    expect(doneKeys(ready)).toContain('teams');
    expect(unlockedKeys(ready)).not.toContain('schedule');
    expect(unlockedKeys({ ...ready, venues: 1 })).toContain('schedule');
  });

  it('requires a schedule for every division that can play', () => {
    const base = { league: true, season: true, venues: 1 };
    expect(doneKeys(progress({ ...base, divisions: [{ teams: 2, scheduled: true }, { teams: 3, scheduled: false }] }))).not.toContain('schedule');
    expect(doneKeys(progress({ ...base, divisions: [{ teams: 2, scheduled: true }, { teams: 1, scheduled: false }] }))).toContain('schedule');
  });

  it('is complete only when every step is done', () => {
    const almost = progress({ league: true, season: true, venues: 2, divisions: [{ teams: 4, scheduled: true }] });
    expect(setupComplete(setupSteps(almost))).toBe(false);
    expect(setupComplete(setupSteps({ ...almost, officials: 1 }))).toBe(true);
  });
});

// Compile the actual Kysely queries against a stub client. Never connect to PostgreSQL.
function service(result: (sql: string) => object[]) {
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
  return { queries, setup: new OrganizationSetupService({ db } as DatabaseService) };
}
const organization = { id: 'org', name: 'Lakeside', suspended_at: null, organization_archived_at: null, setup_started_at: null, setup_dismissed_at: null, setup_completed_at: null };

describe('organization setup access', () => {
  it('hides other owners’ organizations and blocks suspended ones', async () => {
    await expect(service(() => []).setup.setup('user', 'org')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service((sql) => sql.includes('from "league"."organizations"') ? [{ ...organization, suspended_at: new Date() }] : [])
      .setup.setup('user', 'org')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('filters by owner and reports an empty organization', async () => {
    const { queries, setup } = service((sql) => sql.includes('from "league"."organizations"') ? [organization] : []);
    const result = await setup.setup('user', 'org');
    expect(queries[0]).toContain('"owner_user_id" = $');
    expect(result.league).toBeNull();
    expect(result.steps.map((step) => step.done)).toEqual([false, false, false, false, false, false, false, false]);
  });

  it('refuses to complete an unfinished setup', async () => {
    const { queries, setup } = service((sql) => sql.includes('from "league"."organizations"') ? [organization] : []);
    await expect(setup.update('user', 'org', 'complete')).rejects.toBeInstanceOf(ConflictException);
    expect(queries.some((sql) => sql.startsWith('update'))).toBe(false);
  });
});
