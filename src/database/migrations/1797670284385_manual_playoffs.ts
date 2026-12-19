import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE league.division_schedules
    DROP CONSTRAINT division_schedules_format_check,
    ADD CONSTRAINT division_schedules_format_check CHECK (
      format IN ('single', 'double') OR
      (format = 'manual' AND playoffs AND cardinality(team_ids) >= playoff_teams)
    )`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`LOCK TABLE league.division_schedules IN ACCESS EXCLUSIVE MODE`.execute(db)
  const manual = await sql`SELECT 1 FROM league.division_schedules WHERE format = 'manual' LIMIT 1`.execute(db)
  if (manual.rows.length) throw new Error('Remove manual playoff brackets before rolling back.')
  await sql`ALTER TABLE league.division_schedules
    DROP CONSTRAINT division_schedules_format_check,
    ADD CONSTRAINT division_schedules_format_check CHECK (format IN ('single', 'double'))`.execute(db)
}
