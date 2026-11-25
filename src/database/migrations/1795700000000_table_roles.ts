import { sql, type Kysely } from 'kysely';

// Splits the scoring table into two roles: the scorer records plays, and an optional clock operator runs both clocks.
// The clock role and its epoch move to the live state so they also cover games without a shot clock.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE league.game_live_states
    ADD COLUMN table_mode text NOT NULL DEFAULT 'solo' CHECK (table_mode IN ('solo', 'split')),
    ADD COLUMN clock_device_id uuid,
    ADD COLUMN clock_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    ADD COLUMN clock_epoch integer NOT NULL DEFAULT 1 CHECK (clock_epoch > 0),
    ADD COLUMN clock_changed_at timestamptz,
    ADD COLUMN scorer_seen_at timestamptz,
    ADD COLUMN clock_seen_at timestamptz`.execute(db);
  await sql`UPDATE league.game_live_states ls SET clock_epoch = sc.epoch, clock_changed_at = sc.last_game_clock_at
    FROM league.game_shot_clocks sc WHERE sc.game_id = ls.game_id`.execute(db);
  await sql`ALTER TABLE league.game_shot_clocks
    DROP COLUMN mode, DROP COLUMN scorer_epoch, DROP COLUMN operator_device_id, DROP COLUMN operator_user_id,
    DROP COLUMN scorer_lease_until, DROP COLUMN operator_lease_until, DROP COLUMN epoch, DROP COLUMN last_game_clock_at`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  const split = await sql`SELECT 1 FROM league.game_live_states WHERE table_mode = 'split' AND finished_at IS NULL LIMIT 1`.execute(db);
  if (split.rows.length) throw new Error('A live game uses a clock operator; refusing to discard the role');
  await sql`ALTER TABLE league.game_shot_clocks
    ADD COLUMN mode text NOT NULL DEFAULT 'single' CHECK (mode IN ('single', 'dual')),
    ADD COLUMN epoch integer NOT NULL DEFAULT 1 CHECK (epoch > 0),
    ADD COLUMN scorer_epoch integer NOT NULL DEFAULT 1 CHECK (scorer_epoch > 0),
    ADD COLUMN operator_device_id uuid,
    ADD COLUMN operator_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    ADD COLUMN scorer_lease_until timestamptz,
    ADD COLUMN operator_lease_until timestamptz,
    ADD COLUMN last_game_clock_at timestamptz`.execute(db);
  await sql`UPDATE league.game_shot_clocks sc SET epoch = ls.clock_epoch, last_game_clock_at = ls.clock_changed_at
    FROM league.game_live_states ls WHERE sc.game_id = ls.game_id`.execute(db);
  await sql`ALTER TABLE league.game_live_states
    DROP COLUMN table_mode, DROP COLUMN clock_device_id, DROP COLUMN clock_user_id, DROP COLUMN clock_epoch,
    DROP COLUMN clock_changed_at, DROP COLUMN scorer_seen_at, DROP COLUMN clock_seen_at`.execute(db);
}
