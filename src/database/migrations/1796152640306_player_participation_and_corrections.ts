import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE league.game_participation (
    game_id uuid NOT NULL REFERENCES league.games(id) ON DELETE CASCADE,
    roster_id uuid NOT NULL REFERENCES league.rosters(id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN ('played', 'dnp')),
    updated_by_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (game_id, roster_id)
  )`.execute(db);
  // Preserve known appearances; missing historical rows cannot establish whether someone played.
  await sql`INSERT INTO league.game_participation (game_id, roster_id, status)
    SELECT game_id, roster_id, 'played' FROM league.player_game_stats ON CONFLICT DO NOTHING`.execute(db);
  await sql`CREATE INDEX game_participation_roster_idx ON league.game_participation(roster_id)`.execute(db);
  await sql`ALTER TABLE league.game_events ADD COLUMN revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0)`.execute(db);
  await sql`CREATE TABLE league.game_event_corrections (
    id uuid PRIMARY KEY,
    event_id uuid NOT NULL REFERENCES league.game_events(id) ON DELETE CASCADE,
    revision integer NOT NULL CHECK (revision > 0),
    before_value jsonb NOT NULL,
    after_value jsonb NOT NULL,
    reason text CHECK (length(reason) <= 240),
    corrected_by_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    corrected_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (event_id, revision)
  )`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('league.game_event_corrections').execute();
  await db.schema.alterTable('league.game_events').dropColumn('revision').execute();
  await db.schema.dropTable('league.game_participation').execute();
}
