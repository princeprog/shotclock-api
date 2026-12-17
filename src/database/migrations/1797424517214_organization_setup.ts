import { sql, type Kysely } from 'kysely';

// Guided owner setup. Organizations that already have a league predate the feature and count as set up.
export async function up(db: Kysely<unknown>) {
  await sql`
    ALTER TABLE league.organizations
      ADD COLUMN setup_started_at timestamptz,
      ADD COLUMN setup_dismissed_at timestamptz,
      ADD COLUMN setup_completed_at timestamptz;
    UPDATE league.organizations o SET setup_completed_at = now()
      WHERE EXISTS (SELECT 1 FROM league.leagues l WHERE l.organization_id = o.id);
  `.execute(db);
}

export async function down(db: Kysely<unknown>) {
  await sql`
    ALTER TABLE league.organizations
      DROP COLUMN setup_started_at,
      DROP COLUMN setup_dismissed_at,
      DROP COLUMN setup_completed_at;
  `.execute(db);
}
