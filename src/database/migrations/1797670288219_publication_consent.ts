import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    ALTER TABLE league.leagues ADD CONSTRAINT leagues_consent_scope UNIQUE (id, organization_id);
    CREATE TABLE league.publication_consents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL,
      league_id uuid NOT NULL,
      season_id uuid NOT NULL,
      player_id uuid NOT NULL,
      approved_fields text[] NOT NULL CHECK (
        cardinality(approved_fields) > 0 AND
        approved_fields <@ ARRAY['name', 'jersey', 'stats', 'plays']::text[]
      ),
      consent_date date NOT NULL,
      authority text NOT NULL CHECK (authority IN ('adult', 'guardian')),
      evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 1 AND 120),
      recorded_by uuid NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL CHECK (expires_at > recorded_at),
      superseded_at timestamptz,
      withdrawn_at timestamptz,
      withdrawn_by uuid,
      CHECK ((withdrawn_at IS NULL) = (withdrawn_by IS NULL)),
      FOREIGN KEY (league_id, organization_id) REFERENCES league.leagues(id, organization_id) ON DELETE CASCADE,
      FOREIGN KEY (season_id, league_id) REFERENCES league.seasons(id, league_id) ON DELETE CASCADE,
      FOREIGN KEY (organization_id, player_id) REFERENCES league.organization_players(organization_id, player_id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX publication_consents_open ON league.publication_consents(season_id, player_id)
      WHERE withdrawn_at IS NULL AND superseded_at IS NULL;
    CREATE INDEX publication_consents_player ON league.publication_consents(organization_id, player_id);
    CREATE INDEX publication_consents_history ON league.publication_consents(season_id, player_id, recorded_at DESC);
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    DROP TABLE league.publication_consents;
    ALTER TABLE league.leagues DROP CONSTRAINT leagues_consent_scope;
  `.execute(db);
}
