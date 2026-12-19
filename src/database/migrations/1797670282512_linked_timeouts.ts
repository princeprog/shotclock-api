import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE league.game_live_states
      ADD COLUMN scorer_claim_id uuid NOT NULL DEFAULT gen_random_uuid();

    -- Pending requests aren't plays. On confirmation the charge uses this same ID
    -- in game_events, and the timing command journal records the clock action.
    CREATE TABLE league.game_timeouts (
      id uuid PRIMARY KEY,
      game_id uuid NOT NULL REFERENCES league.game_live_states(game_id) ON DELETE CASCADE,
      season_team_id uuid NOT NULL REFERENCES league.season_teams(id),
      period smallint NOT NULL CHECK (period BETWEEN 1 AND 20),
      status text NOT NULL CHECK (status IN ('pending', 'active', 'completed', 'cancelled')),
      requested_by_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
      device_id uuid NOT NULL,
      scorer_claim_id uuid NOT NULL,
      clock_epoch integer NOT NULL,
      request_payload text NOT NULL,
      requested_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX game_timeouts_open ON league.game_timeouts(game_id)
      WHERE status IN ('pending', 'active');
    CREATE INDEX game_timeouts_history ON league.game_timeouts(game_id, updated_at DESC);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE league.game_timeouts;
    ALTER TABLE league.game_live_states DROP COLUMN scorer_claim_id;
  `.execute(db);
}
