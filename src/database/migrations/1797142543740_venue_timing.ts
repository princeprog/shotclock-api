import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    ALTER TABLE league.game_live_states
      ADD COLUMN timing_mode text NOT NULL DEFAULT 'stats' CHECK (timing_mode IN ('stats', 'game', 'both')),
      ADD COLUMN clock_revision integer NOT NULL DEFAULT 0,
      ADD COLUMN timeout_seconds integer NOT NULL DEFAULT 60 CHECK (timeout_seconds BETWEEN 1 AND 600),
      ADD COLUMN timeout_ms integer,
      ADD COLUMN timeout_since timestamptz,
      ADD COLUMN possession text CHECK (possession IN ('home','away')),
      ADD COLUMN shot_armed boolean NOT NULL DEFAULT true;
    CREATE TABLE league.timing_commands (
      game_id uuid NOT NULL REFERENCES league.game_live_states(game_id) ON DELETE CASCADE,
      command_id uuid NOT NULL, user_id uuid NOT NULL, device_id uuid NOT NULL,
      epoch integer NOT NULL, revision integer NOT NULL, payload text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, command_id)
    );
    CREATE TABLE league.venue_displays (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      game_id uuid NOT NULL REFERENCES league.game_live_states(game_id) ON DELETE CASCADE,
      created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      pairing_hash text UNIQUE, session_hash text UNIQUE, expires_at timestamptz NOT NULL,
      revoked_at timestamptz
    );
    CREATE INDEX venue_displays_game ON league.venue_displays(game_id);
  `.execute(db);
}

export async function down(db: Kysely<unknown>) {
  await sql`
    DROP TABLE league.venue_displays, league.timing_commands;
    ALTER TABLE league.game_live_states
      DROP COLUMN timing_mode, DROP COLUMN clock_revision, DROP COLUMN timeout_seconds,
      DROP COLUMN timeout_ms, DROP COLUMN timeout_since, DROP COLUMN possession, DROP COLUMN shot_armed;
  `.execute(db);
}
