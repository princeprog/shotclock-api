import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE auth.admin_accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL,
      email text UNIQUE NOT NULL CHECK (email = lower(trim(email))), password_hash text NOT NULL,
      enabled boolean NOT NULL DEFAULT true, last_login_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE auth.admin_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      admin_id uuid NOT NULL REFERENCES auth.admin_accounts(id), token_hash text NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT now(), last_active_at timestamptz NOT NULL DEFAULT now(),
      confirmed_at timestamptz NOT NULL DEFAULT now(), idle_expires_at timestamptz NOT NULL,
      absolute_expires_at timestamptz NOT NULL, revoked_at timestamptz
    );
    CREATE INDEX admin_sessions_account_idx ON auth.admin_sessions(admin_id) WHERE revoked_at IS NULL;
    ALTER TABLE league.organizations
      ADD COLUMN suspended_at timestamptz,
      ADD COLUMN suspended_by_admin_id uuid REFERENCES auth.admin_accounts(id),
      ADD COLUMN suspension_reason text;
    CREATE TABLE league.organization_invitations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type text NOT NULL CHECK (type IN ('onboarding','transfer')),
      organization_name text NOT NULL, organization_id uuid REFERENCES league.organizations(id) ON DELETE SET NULL,
      expected_owner_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
      email text NOT NULL CHECK (email = lower(trim(email))), token_hash text UNIQUE NOT NULL,
      issued_by uuid NOT NULL REFERENCES auth.admin_accounts(id),
      created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
      accepted_at timestamptz, accepted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
      revoked_at timestamptz, delivery_status text NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending','sent','failed')),
      delivery_attempt_at timestamptz, CHECK (accepted_at IS NULL OR revoked_at IS NULL)
    );
    CREATE UNIQUE INDEX pending_organization ON league.organization_invitations(lower(organization_name), email)
      WHERE type='onboarding' AND accepted_at IS NULL AND revoked_at IS NULL;
    CREATE UNIQUE INDEX pending_transfer ON league.organization_invitations(organization_id)
      WHERE type='transfer' AND accepted_at IS NULL AND revoked_at IS NULL;
    CREATE TABLE auth.admin_activity_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor text NOT NULL, admin_id uuid REFERENCES auth.admin_accounts(id),
      user_id uuid, organization_id uuid, organization_name text, action text NOT NULL,
      metadata jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX admin_activity_organization_idx ON auth.admin_activity_logs(organization_id, created_at DESC);
    CREATE INDEX admin_activity_time_idx ON auth.admin_activity_logs(created_at DESC);
  `.execute(db);
}

export async function down(db: Kysely<unknown>) {
  await sql`
    DROP TABLE auth.admin_activity_logs, league.organization_invitations;
    ALTER TABLE league.organizations DROP COLUMN suspended_at, DROP COLUMN suspended_by_admin_id, DROP COLUMN suspension_reason;
    DROP TABLE auth.admin_sessions, auth.admin_accounts;
  `.execute(db);
}
