import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE league.organization_members (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES league.organizations(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      role text NOT NULL DEFAULT 'admin' CHECK (role = 'admin'),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, user_id)
    );
    CREATE INDEX organization_members_user ON league.organization_members(user_id);

    CREATE TABLE league.organization_staff_invitations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES league.organizations(id) ON DELETE CASCADE,
      email text NOT NULL CHECK (email = lower(trim(email))),
      token_hash text UNIQUE NOT NULL,
      invited_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
      accepted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
      accepted_at timestamptz, revoked_at timestamptz,
      delivery_status text NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending','sent','failed')),
      CHECK (accepted_at IS NULL OR revoked_at IS NULL)
    );
    CREATE UNIQUE INDEX pending_staff ON league.organization_staff_invitations(organization_id, email)
      WHERE accepted_at IS NULL AND revoked_at IS NULL;

    CREATE TABLE league.organization_activity_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES league.organizations(id) ON DELETE CASCADE,
      actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
      action text NOT NULL, record_id uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX organization_activity_time ON league.organization_activity_logs(organization_id, created_at DESC, id DESC);
  `.execute(db);
}

export async function down(db: Kysely<unknown>) {
  await sql`
    DO $$ BEGIN
      IF EXISTS (SELECT FROM league.organization_members)
        OR EXISTS (SELECT FROM league.organization_activity_logs)
        OR EXISTS (SELECT FROM league.organization_staff_invitations)
      THEN RAISE EXCEPTION 'Preserve staff assignments, invitations and activity before rollback'; END IF;
    END $$;
    DROP TABLE league.organization_members, league.organization_staff_invitations, league.organization_activity_logs;
  `.execute(db);
}
