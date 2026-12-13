import type { Kysely, Transaction } from 'kysely';
import type { DB, JsonObject } from '../database/db';

export type Admin = { id: string; name: string; email: string };
export type AdminSession = { admin: Admin; sessionId: string; confirmedAt: Date };

export function audit(
  db: Kysely<DB> | Transaction<DB>,
  action: string,
  actor: Admin | { userId: string; email: string } | null,
  org?: { id?: string | null; name: string },
  metadata: JsonObject = {},
) {
  return db
    .insertInto('auth.admin_activity_logs')
    .values({
      action,
      actor: actor?.email ?? 'System',
      admin_id: actor && 'id' in actor ? actor.id : null,
      user_id: actor && 'userId' in actor ? actor.userId : null,
      organization_id: org?.id,
      organization_name: org?.name,
      metadata,
    })
    .execute();
}
