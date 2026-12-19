import { ConflictException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../database/db';

type Scope = { organizationId: string; playerId: string; adminId: string };
type Tx = Transaction<DB>;

// Use the same serialization boundary as roster edits, player forks and deletion.
export async function lockPlayer(tx: Tx, id: string) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`.execute(tx);
}

export async function restrictPlayer(tx: Tx, scope: Scope, anonymize: boolean, now: Date) {
  const { organizationId, playerId, adminId } = scope;
  const current = await tx
    .selectFrom('league.organization_players')
    .select(['processing_restricted_at', 'anonymized_at'])
    .where('organization_id', '=', organizationId)
    .where('player_id', '=', playerId)
    .forUpdate()
    .executeTakeFirst();
  if (!current || current.anonymized_at || (anonymize && !current.processing_restricted_at))
    throw new ConflictException('The scoped player record changed. Recheck this request.');

  const restrictedAt = current.processing_restricted_at ?? now;
  await tx
    .updateTable('league.organization_players')
    .set({ processing_restricted_at: restrictedAt })
    .where('organization_id', '=', organizationId)
    .where('player_id', '=', playerId)
    .execute();
  await tx
    .updateTable('league.publication_consents')
    .set({ withdrawn_at: now, withdrawn_by: adminId })
    .where('organization_id', '=', organizationId)
    .where('player_id', '=', playerId)
    .where('withdrawn_at', 'is', null)
    .where('superseded_at', 'is', null)
    .execute();
  if (!anonymize) return;

  // Replace only this organization's identity. Stable roster IDs keep game events and results intact.
  const replacement = await tx
    .insertInto('league.players')
    .values({ first_name: 'Anonymous', last_name: 'Player', user_id: null, date_of_birth: null, position: null })
    .returning('id')
    .executeTakeFirstOrThrow();
  await tx
    .insertInto('league.organization_players')
    .values({
      organization_id: organizationId,
      player_id: replacement.id,
      processing_restricted_at: restrictedAt,
      anonymized_at: now,
    })
    .execute();
  await tx
    .updateTable('league.rosters')
    .set({ player_id: replacement.id, jersey_number: null, updated_at: now })
    .where('player_id', '=', playerId)
    .where(
      'season_id',
      'in',
      tx
        .selectFrom('league.seasons as s')
        .innerJoin('league.leagues as l', 'l.id', 's.league_id')
        .select('s.id')
        .where('l.organization_id', '=', organizationId),
    )
    .execute();
  // Preserve consent history and existing withdrawals without retaining evidence pointers.
  await tx
    .updateTable('league.publication_consents')
    .set({ player_id: replacement.id, evidence_reference: '[redacted]' })
    .where('organization_id', '=', organizationId)
    .where('player_id', '=', playerId)
    .execute();
  await tx
    .updateTable('auth.privacy_requests')
    .set({ player_id: null, details: '[player details removed]' })
    .where('organization_id', '=', organizationId)
    .where('player_id', '=', playerId)
    .execute();
  await tx
    .deleteFrom('league.organization_players')
    .where('organization_id', '=', organizationId)
    .where('player_id', '=', playerId)
    .execute();
  // A shared person or legacy roster in a different organization must survive untouched.
  await tx
    .deleteFrom('league.players')
    .where('id', '=', playerId)
    .where((eb) =>
      eb.not(
        eb.exists(eb.selectFrom('league.organization_players').select('player_id').where('player_id', '=', playerId)),
      ),
    )
    .where((eb) => eb.not(eb.exists(eb.selectFrom('league.rosters').select('id').where('player_id', '=', playerId))))
    .execute();
}
