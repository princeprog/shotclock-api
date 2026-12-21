import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE auth.error_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      fingerprint text NOT NULL UNIQUE CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
      source text NOT NULL CHECK (source IN ('api','organizer')),
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
      message text NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
      route text NOT NULL CHECK (length(route) BETWEEN 1 AND 200),
      status integer CHECK (status BETWEEN 100 AND 599),
      stack text CHECK (length(stack) <= 4000),
      count integer NOT NULL DEFAULT 1 CHECK (count >= 1),
      first_seen_at timestamptz NOT NULL DEFAULT now(),
      last_seen_at timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz,
      resolved_by uuid REFERENCES auth.admin_accounts(id) ON DELETE SET NULL,
      CHECK (resolved_by IS NULL OR resolved_at IS NOT NULL)
    );
    CREATE INDEX error_events_open_idx ON auth.error_events (last_seen_at DESC) WHERE resolved_at IS NULL;
    CREATE INDEX error_events_seen_idx ON auth.error_events (last_seen_at DESC);
  `.execute(db);
}

// Error groups are diagnostics, so the rollback discards them.
export async function down(db: Kysely<unknown>) {
  await sql`DROP TABLE auth.error_events`.execute(db);
}
