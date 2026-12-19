import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE auth.legal_acceptances (
      user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      terms_version text NOT NULL CHECK (length(terms_version) BETWEEN 1 AND 64),
      notice_version text NOT NULL CHECK (length(notice_version) BETWEEN 1 AND 64),
      accepted_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, terms_version, notice_version)
    );

    ALTER TABLE league.organization_players
      ADD COLUMN processing_restricted_at timestamptz,
      ADD COLUMN anonymized_at timestamptz,
      ADD CHECK (anonymized_at IS NULL OR processing_restricted_at IS NOT NULL);

    CREATE TABLE auth.privacy_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      requester_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
      kind text NOT NULL CHECK (kind IN ('access','rectification','withdrawal','deletion')),
      subject text NOT NULL CHECK (subject IN ('account','player')),
      organization_id uuid REFERENCES league.organizations(id) ON DELETE SET NULL,
      player_id uuid REFERENCES league.players(id) ON DELETE SET NULL,
      details text NOT NULL CHECK (length(trim(details)) BETWEEN 1 AND 1000),
      status text NOT NULL DEFAULT 'pending_verification'
        CHECK (status IN ('pending_verification','verified','restricted','resolved','declined')),
      created_at timestamptz NOT NULL DEFAULT now(),
      verified_at timestamptz,
      restricted_at timestamptz,
      closed_at timestamptz,
      resolution text CHECK (length(trim(resolution)) BETWEEN 1 AND 1000),
      CHECK (subject = 'player' OR (organization_id IS NULL AND player_id IS NULL)),
      CHECK (status NOT IN ('verified','restricted','resolved') OR verified_at IS NOT NULL),
      CHECK (status <> 'restricted' OR restricted_at IS NOT NULL),
      CHECK (restricted_at IS NULL OR verified_at IS NOT NULL),
      CHECK ((status IN ('resolved','declined')) = (closed_at IS NOT NULL)),
      CHECK ((closed_at IS NULL) = (resolution IS NULL))
    );
    CREATE INDEX privacy_requests_requester_idx ON auth.privacy_requests (requester_id, created_at DESC, id);
    CREATE INDEX privacy_requests_queue_idx ON auth.privacy_requests (status, created_at, id);
    CREATE INDEX privacy_requests_player_idx ON auth.privacy_requests (organization_id, player_id);

    CREATE TABLE auth.privacy_request_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      request_id uuid NOT NULL REFERENCES auth.privacy_requests(id) ON DELETE CASCADE,
      admin_id uuid NOT NULL REFERENCES auth.admin_accounts(id),
      action text NOT NULL CHECK (action IN ('verify','restrict','resolve','decline','anonymize')),
      note text NOT NULL CHECK (length(trim(note)) BETWEEN 1 AND 1000),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX privacy_request_events_request_idx ON auth.privacy_request_events (request_id, id);
  `.execute(db);
}

export async function down(db: Kysely<unknown>) {
  await sql`
    DROP TABLE auth.privacy_request_events, auth.privacy_requests, auth.legal_acceptances;
    ALTER TABLE league.organization_players DROP COLUMN anonymized_at, DROP COLUMN processing_restricted_at;
  `.execute(db);
}
