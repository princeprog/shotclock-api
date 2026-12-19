import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { RateLimitService } from '../common/rate-limit.service';
import { DatabaseService } from '../database/database.service';
import { canManage } from '../league/organization-access';
import { versions, type AcceptanceDto, type PrivacyRequestDto } from './privacy.dto';

export const PAGE_SIZE = 20;

@Injectable()
export class PrivacyService {
  constructor(
    private readonly store: DatabaseService,
    private readonly limits: RateLimitService,
  ) {}

  async acceptance(userId: string) {
    const row = await this.store.db
      .selectFrom('auth.legal_acceptances')
      .select('accepted_at')
      .where('user_id', '=', userId)
      .where('terms_version', '=', versions.termsVersion)
      .where('notice_version', '=', versions.noticeVersion)
      .executeTakeFirst();
    return { userId, ...versions, acceptedAt: row?.accepted_at ?? null };
  }

  async accept(userId: string, input: AcceptanceDto) {
    if (input.termsVersion !== versions.termsVersion || input.noticeVersion !== versions.noticeVersion)
      throw new ConflictException('The documents have changed. Reload to review the new versions.');
    await this.store.db
      .insertInto('auth.legal_acceptances')
      .values({ user_id: userId, terms_version: versions.termsVersion, notice_version: versions.noticeVersion })
      .onConflict((oc) => oc.doNothing())
      .execute();
    return this.acceptance(userId);
  }

  async submit(userId: string, input: PrivacyRequestDto) {
    const { kind, details, organizationId, playerId } = input;
    if (!!organizationId !== !!playerId) throw new BadRequestException('Select both the organization and player.');
    await this.limits.enforce('privacy:submit:' + userId, 10, 900);
    return this.store.db.transaction().execute(async (tx) => {
      if (organizationId && playerId) {
        const link = await tx
          .selectFrom('league.organization_players as op')
          .innerJoin('league.organizations as o', 'o.id', 'op.organization_id')
          .select('o.id')
          .where('op.organization_id', '=', organizationId)
          .where('op.player_id', '=', playerId)
          .where('op.anonymized_at', 'is', null)
          .where('o.archived_at', 'is', null)
          .where('o.suspended_at', 'is', null)
          .where(canManage(userId))
          .forShare()
          .executeTakeFirst();
        if (!link) throw new NotFoundException();
      }
      return tx
        .insertInto('auth.privacy_requests')
        .values({
          requester_id: userId,
          kind,
          details,
          subject: playerId ? 'player' : 'account',
          organization_id: organizationId ?? null,
          player_id: playerId ?? null,
        })
        .returning(['id', 'status'])
        .executeTakeFirstOrThrow();
    });
  }

  async requests(userId: string, page: number) {
    const rows = await this.store.db
      .selectFrom('auth.privacy_requests')
      .select(['id', 'kind', 'subject', 'details', 'status', 'created_at', 'closed_at', 'resolution'])
      .where('requester_id', '=', userId)
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .offset((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE + 1)
      .execute();
    return { items: rows.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE };
  }
}
