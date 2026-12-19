import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    ALTER TABLE league.publication_consents ADD COLUMN allow_downloads boolean NOT NULL DEFAULT false,
      ADD CONSTRAINT publication_download_fields CHECK (
        NOT allow_downloads OR approved_fields @> ARRAY['name','stats']::text[]
      );

    CREATE TABLE league.roster_imports (
      id uuid PRIMARY KEY,
      season_id uuid NOT NULL REFERENCES league.seasons(id) ON DELETE CASCADE,
      actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
      fingerprint text NOT NULL,
      created integer NOT NULL CHECK (created >= 0),
      reused integer NOT NULL CHECK (reused >= 0),
      skipped integer NOT NULL CHECK (skipped >= 0),
      created_at timestamptz NOT NULL DEFAULT now(),
      CHECK (created + reused + skipped BETWEEN 1 AND 1000)
    );
    CREATE INDEX roster_imports_season ON league.roster_imports(season_id, created_at DESC);
    CREATE INDEX roster_imports_actor ON league.roster_imports(actor_id);
  `.execute(db);
}

export async function down(db: Kysely<unknown>) {
  await sql`
    LOCK TABLE league.roster_imports, league.publication_consents IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM league.roster_imports)
         OR EXISTS (SELECT 1 FROM league.publication_consents WHERE allow_downloads)
      THEN RAISE EXCEPTION 'Preserve import receipts and download permissions before rollback'; END IF;
    END $$;
    DROP TABLE league.roster_imports;
    ALTER TABLE league.publication_consents DROP COLUMN allow_downloads;
  `.execute(db);
}
