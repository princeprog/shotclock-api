import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE auth.feedback (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      submitter_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
      organization_id uuid REFERENCES league.organizations(id) ON DELETE SET NULL,
      kind text NOT NULL CHECK (kind IN ('problem','suggestion','question')),
      impact text CHECK (impact IN ('blocking','major','minor')),
      summary text NOT NULL CHECK (length(trim(summary)) BETWEEN 3 AND 140),
      details text NOT NULL CHECK (length(trim(details)) BETWEEN 1 AND 4000),
      context jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(context) = 'object' AND pg_column_size(context) <= 4096),
      status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','reviewing','planned','resolved','declined')),
      priority text CHECK (priority IN ('urgent','high','normal','low')),
      awaiting_operator boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      closed_at timestamptz,
      CHECK (kind = 'problem' OR impact IS NULL),
      CHECK ((status IN ('resolved','declined')) = (closed_at IS NOT NULL)),
      CHECK (closed_at IS NULL OR NOT awaiting_operator)
    );
    CREATE INDEX feedback_submitter_idx ON auth.feedback (submitter_id, updated_at DESC, id);
    CREATE INDEX feedback_queue_idx ON auth.feedback (awaiting_operator, closed_at, updated_at);
    CREATE INDEX feedback_organization_idx ON auth.feedback (organization_id);

    CREATE TABLE auth.feedback_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      feedback_id uuid NOT NULL REFERENCES auth.feedback(id) ON DELETE CASCADE,
      admin_id uuid REFERENCES auth.admin_accounts(id),
      author text NOT NULL CHECK (author IN ('operator','submitter')),
      kind text NOT NULL CHECK (kind IN ('change','reply','note','comment')),
      body text CHECK (length(trim(body)) BETWEEN 1 AND 2000),
      status text CHECK (status IN ('new','reviewing','planned','resolved','declined')),
      priority text CHECK (priority IN ('urgent','high','normal','low')),
      created_at timestamptz NOT NULL DEFAULT now(),
      CHECK ((author = 'operator') = (admin_id IS NOT NULL)),
      CHECK ((author = 'submitter') = (kind = 'comment')),
      CHECK ((kind = 'change') = (body IS NULL)),
      CHECK (kind = 'change' OR (status IS NULL AND priority IS NULL)),
      CHECK (kind <> 'change' OR status IS NOT NULL OR priority IS NOT NULL)
    );
    CREATE INDEX feedback_events_feedback_idx ON auth.feedback_events (feedback_id, id);
  `.execute(db);
}

// Pilot feedback is product evidence; export or delete it deliberately before rolling back.
export async function down(db: Kysely<unknown>) {
  await sql`
    LOCK TABLE auth.feedback IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM auth.feedback) THEN RAISE EXCEPTION 'Preserve pilot feedback before rollback'; END IF;
    END $$;
    DROP TABLE auth.feedback_events, auth.feedback;
  `.execute(db);
}
