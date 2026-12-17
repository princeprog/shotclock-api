import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    ALTER TABLE league.league_members DROP CONSTRAINT league_members_role_check,
      ADD CONSTRAINT league_members_role_check CHECK (role IN ('scorekeeper', 'statistician', 'timekeeper'));
    ALTER TABLE league.invitations DROP CONSTRAINT invitations_role_check,
      ADD CONSTRAINT invitations_role_check CHECK (role IN ('scorekeeper', 'statistician', 'timekeeper'));
  `.execute(db);
}

// Revalidation deliberately fails if a specialist assignment or invitation still exists.
export async function down(db: Kysely<unknown>) {
  await sql`
    ALTER TABLE league.league_members DROP CONSTRAINT league_members_role_check,
      ADD CONSTRAINT league_members_role_check CHECK (role = 'scorekeeper');
    ALTER TABLE league.invitations DROP CONSTRAINT invitations_role_check,
      ADD CONSTRAINT invitations_role_check CHECK (role = 'scorekeeper');
  `.execute(db);
}
