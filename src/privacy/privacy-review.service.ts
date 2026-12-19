import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { audit, type Admin } from '../admin/audit';
import { DatabaseService } from '../database/database.service';
import { WebsiteRevalidationService } from '../public/website-revalidation.service';
import { lockPlayer, restrictPlayer } from './player-privacy';
import { reviewTransition } from './privacy-workflow';
import type { ReviewDto, ReviewQueue } from './privacy.dto';
import { PAGE_SIZE } from './privacy.service';

@Injectable()
export class PrivacyReviewService {
  constructor(
    private readonly store: DatabaseService,
    private readonly website: WebsiteRevalidationService,
  ) {}

  async queue({ page, status }: ReviewQueue) {
    let query = this.store.db
      .selectFrom('auth.privacy_requests as r')
      .leftJoin('auth.users as u', 'u.id', 'r.requester_id')
      .leftJoin('league.organizations as o', 'o.id', 'r.organization_id')
      .select([
        'r.id',
        'r.kind',
        'r.subject',
        'r.status',
        'r.details',
        'r.created_at',
        'r.closed_at',
        'r.verified_at',
        'r.restricted_at',
        'r.resolution',
        'r.player_id',
        'r.organization_id',
        'u.email as requester',
        'o.name as organization',
      ]);
    if (status) query = query.where('r.status', '=', status);
    const rows = await query
      .orderBy('r.created_at')
      .orderBy('r.id')
      .limit(PAGE_SIZE + 1)
      .offset((page - 1) * PAGE_SIZE)
      .execute();
    const items = rows.slice(0, PAGE_SIZE);
    const events = items.length
      ? await this.store.db
          .selectFrom('auth.privacy_request_events as e')
          .innerJoin('auth.admin_accounts as a', 'a.id', 'e.admin_id')
          .select(['e.request_id', 'e.action', 'e.note', 'e.created_at', 'a.name as reviewer'])
          .where(
            'e.request_id',
            'in',
            items.map((row) => row.id),
          )
          .orderBy('e.id')
          .execute()
      : [];
    return {
      items: items.map((row) => ({ ...row, events: events.filter((e) => e.request_id === row.id) })),
      hasMore: rows.length > PAGE_SIZE,
    };
  }

  async decide(admin: Admin, id: string, input: ReviewDto) {
    const { action, note, method } = input;
    const result = await this.store.db.transaction().execute(async (tx) => {
      // Lock in player-first order because de-identification also detaches earlier requests.
      const target = await tx
        .selectFrom('auth.privacy_requests')
        .select('player_id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!target) throw new NotFoundException();
      if (target.player_id) await lockPlayer(tx, target.player_id);
      const current = await tx
        .selectFrom('auth.privacy_requests')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!current) throw new NotFoundException();
      const status = reviewTransition(current, input);
      const closed = status === 'resolved' || status === 'declined';
      const now = new Date();
      const org = current.organization_id;
      let refresh = false;
      if (action !== 'decline' && !current.requester_id)
        throw new ConflictException('The requester account is unavailable.');
      if (current.subject === 'player' && action !== 'decline') {
        const playerId = current.player_id;
        if (!org || !playerId || target.player_id !== playerId)
          throw new ConflictException('The player record changed. Check the scope.');
        if (action === 'restrict' || action === 'anonymize') {
          await restrictPlayer(tx, { organizationId: org, playerId, adminId: admin.id }, action === 'anonymize', now);
          refresh = true;
        }
      }
      const row = await tx
        .updateTable('auth.privacy_requests')
        .set({
          status,
          verified_at: action === 'verify' ? now : current.verified_at,
          restricted_at: action === 'restrict' ? now : current.restricted_at,
          closed_at: closed ? now : null,
          resolution: closed
            ? (input.resolution ??
              'We could not verify this request. Contact your organizer through a known channel.')
            : null,
        })
        .where('id', '=', id)
        .returning(['id', 'status'])
        .executeTakeFirstOrThrow();
      await tx
        .insertInto('auth.privacy_request_events')
        .values({ request_id: id, admin_id: admin.id, action, note: method ? method + ' — ' + note : note })
        .execute();
      await audit(tx, 'privacy_' + action, admin, undefined, { requestId: id, status });
      return { row, refreshOrg: refresh ? org : null };
    });
    if (result.refreshOrg) {
      const snapshot = await this.website.snapshot('POST', '/league/organizations/' + result.refreshOrg);
      await this.website.afterWrite(snapshot);
    }
    return result.row;
  }
}
