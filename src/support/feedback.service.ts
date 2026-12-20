import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'kysely';
import { audit, type Admin } from '../admin/audit';
import { AuthMailer } from '../auth/auth-mailer.service';
import { mailbox, portalOrigin } from '../common/operator-settings';
import { RateLimitService } from '../common/rate-limit.service';
import { DatabaseService } from '../database/database.service';
import type { CommentDto, FeedbackDto, FeedbackQueue, FeedbackStatus, FeedbackUpdateDto } from './feedback.dto';
import { closedStatuses, feedbackReference, operatorUpdate, referencePrefix } from './feedback-rules';

export const PAGE_SIZE = 20;
const kindLabels = { problem: 'Problem', suggestion: 'Suggestion', question: 'Question' } as const;
const statusLabels: Record<FeedbackStatus, string> = {
  new: 'Received',
  reviewing: 'Under review',
  planned: 'Planned',
  resolved: 'Resolved',
  declined: 'Closed',
};

@Injectable()
export class FeedbackService {
  private readonly notifyTo?: string;
  private readonly portal?: string;
  private readonly organizer: string;

  constructor(
    private readonly store: DatabaseService,
    private readonly limits: RateLimitService,
    private readonly mailer: AuthMailer,
    config: ConfigService,
  ) {
    this.notifyTo = mailbox(config.get<string>('FEEDBACK_NOTIFY_EMAIL'), 'FEEDBACK_NOTIFY_EMAIL');
    this.portal = portalOrigin(config.get<string>('ADMIN_PORTAL_URL'), config.get<string>('NODE_ENV') === 'production');
    this.organizer = new URL(config.getOrThrow<string>('FRONTEND_URL')).origin;
  }

  async submit(user: { id: string; email: string }, input: FeedbackDto) {
    if (input.impact && input.kind !== 'problem') throw new BadRequestException('Only problems have an impact.');
    await this.limits.enforce('feedback:submit:' + user.id, 10, 3600);
    const organization = input.organizationId ? await this.accessibleOrganization(user.id, input.organizationId) : null;
    const context = Object.fromEntries(Object.entries(input.context ?? {}).filter(([, value]) => value !== undefined)) as Record<string, string | boolean>;
    const row = await this.store.db
      .insertInto('auth.feedback')
      .values({
        submitter_id: user.id,
        organization_id: organization?.id ?? null,
        kind: input.kind,
        impact: input.impact ?? null,
        summary: input.summary,
        details: input.details,
        context,
      })
      .returning(['id', 'status', 'created_at'])
      .executeTakeFirstOrThrow();
    const reference = feedbackReference(row.id);
    this.notifyOperator(`[Shotclock] ${kindLabels[input.kind]}${input.impact === 'blocking' ? ' (blocking)' : ''}: ${input.summary}`, [
      `${user.email} sent new feedback.`,
      '',
      'Reference: ' + reference,
      'Type: ' + kindLabels[input.kind] + (input.impact ? ' · ' + input.impact : ''),
      ...(organization ? ['Organization: ' + organization.name] : []),
      ...(input.context?.page ? ['Page: ' + input.context.page] : []),
      'Summary: ' + input.summary,
      '',
      this.portalLink(reference),
    ]);
    return { id: row.id, reference, status: row.status, created_at: row.created_at };
  }

  async mine(userId: string, page: number) {
    const rows = await this.store.db
      .selectFrom('auth.feedback')
      .select(['id', 'kind', 'impact', 'summary', 'details', 'status', 'created_at', 'updated_at', 'closed_at'])
      .where('submitter_id', '=', userId)
      .orderBy('updated_at', 'desc')
      .orderBy('id')
      .offset((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE + 1)
      .execute();
    const items = rows.slice(0, PAGE_SIZE);
    // Submitters see replies, their own comments and public status changes, never notes or priorities.
    const events = items.length
      ? await this.store.db
          .selectFrom('auth.feedback_events')
          .select(['id', 'feedback_id', 'author', 'kind', 'body', 'status', 'created_at'])
          .where(
            'feedback_id',
            'in',
            items.map((item) => item.id),
          )
          .where((eb) => eb.or([eb('kind', 'in', ['reply', 'comment']), eb.and([eb('kind', '=', 'change'), eb('status', 'is not', null)])]))
          .orderBy('id')
          .execute()
      : [];
    return {
      items: items.map((item) => ({
        ...item,
        reference: feedbackReference(item.id),
        events: events
          .filter((event) => event.feedback_id === item.id)
          .map(({ id, author, kind, body, status, created_at }) => ({ id, author, kind, body, status, created_at })),
      })),
      hasMore: rows.length > PAGE_SIZE,
    };
  }

  async comment(user: { id: string; email: string }, id: string, input: CommentDto) {
    await this.limits.enforce('feedback:comment:' + user.id, 30, 3600);
    const result = await this.store.db.transaction().execute(async (tx) => {
      const current = await tx
        .selectFrom('auth.feedback')
        .select(['id', 'status', 'summary'])
        .where('id', '=', id)
        .where('submitter_id', '=', user.id)
        .forUpdate()
        .executeTakeFirst();
      if (!current) throw new NotFoundException();
      if (closedStatuses.includes(current.status as FeedbackStatus))
        throw new ConflictException('This feedback is closed. Send new feedback instead.');
      const event = await tx
        .insertInto('auth.feedback_events')
        .values({ feedback_id: id, author: 'submitter', kind: 'comment', body: input.body })
        .returning(['id', 'created_at'])
        .executeTakeFirstOrThrow();
      await tx.updateTable('auth.feedback').set({ awaiting_operator: true, updated_at: sql`now()` }).where('id', '=', id).execute();
      return { event, summary: current.summary };
    });
    const reference = feedbackReference(id);
    this.notifyOperator(`[Shotclock] New comment on ${reference}: ${result.summary}`, [
      `${user.email} added a comment to their feedback.`,
      '',
      'Reference: ' + reference,
      '',
      this.portalLink(reference),
    ]);
    return result.event;
  }

  async queue({ page, view, kind, priority, organizationId, reference }: FeedbackQueue) {
    let query = this.store.db
      .selectFrom('auth.feedback as f')
      .leftJoin('auth.users as u', 'u.id', 'f.submitter_id')
      .leftJoin('league.organizations as o', 'o.id', 'f.organization_id')
      .select([
        'f.id',
        'f.kind',
        'f.impact',
        'f.summary',
        'f.status',
        'f.priority',
        'f.awaiting_operator',
        'f.created_at',
        'f.updated_at',
        'f.organization_id',
        'o.name as organization',
        'u.email as submitter',
      ]);
    if (view === 'awaiting') query = query.where('f.awaiting_operator', '=', true).where('f.closed_at', 'is', null);
    if (view === 'open') query = query.where('f.closed_at', 'is', null);
    if (view === 'closed') query = query.where('f.closed_at', 'is not', null);
    if (kind) query = query.where('f.kind', '=', kind);
    if (priority) query = priority === 'none' ? query.where('f.priority', 'is', null) : query.where('f.priority', '=', priority);
    if (organizationId) query = query.where('f.organization_id', '=', organizationId);
    const prefix = reference && referencePrefix(reference);
    if (prefix) query = query.where(sql<string>`f.id::text`, 'like', prefix + '%');
    // Urgent and high come first, then feedback nobody has triaged yet. The waiting view starts with the oldest.
    const rank = sql<number>`CASE f.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 3 WHEN 'low' THEN 4 ELSE 2 END`;
    const rows = await query
      .orderBy(rank)
      .orderBy('f.updated_at', view === 'awaiting' ? 'asc' : 'desc')
      .orderBy('f.id')
      .offset((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE + 1)
      .execute();
    return {
      items: rows.slice(0, PAGE_SIZE).map((row) => ({ ...row, reference: feedbackReference(row.id) })),
      hasMore: rows.length > PAGE_SIZE,
    };
  }

  async detail(id: string) {
    const item = await this.store.db
      .selectFrom('auth.feedback as f')
      .leftJoin('auth.users as u', 'u.id', 'f.submitter_id')
      .leftJoin('league.organizations as o', 'o.id', 'f.organization_id')
      .select([
        'f.id',
        'f.kind',
        'f.impact',
        'f.summary',
        'f.details',
        'f.context',
        'f.status',
        'f.priority',
        'f.awaiting_operator',
        'f.created_at',
        'f.updated_at',
        'f.closed_at',
        'f.organization_id',
        'o.name as organization',
        'u.email as submitter',
        'u.name as submitter_name',
      ])
      .where('f.id', '=', id)
      .executeTakeFirst();
    if (!item) throw new NotFoundException();
    const events = await this.store.db
      .selectFrom('auth.feedback_events as e')
      .leftJoin('auth.admin_accounts as a', 'a.id', 'e.admin_id')
      .select(['e.id', 'e.author', 'e.kind', 'e.body', 'e.status', 'e.priority', 'e.created_at', 'a.name as operator'])
      .where('e.feedback_id', '=', id)
      .orderBy('e.id')
      .execute();
    return { ...item, reference: feedbackReference(item.id), events };
  }

  async update(admin: Admin, id: string, input: FeedbackUpdateDto) {
    const result = await this.store.db.transaction().execute(async (tx) => {
      const current = await tx
        .selectFrom('auth.feedback as f')
        .leftJoin('auth.users as u', 'u.id', 'f.submitter_id')
        .leftJoin('league.organizations as o', 'o.id', 'f.organization_id')
        .select(['f.id', 'f.status', 'f.priority', 'f.awaiting_operator', 'f.summary', 'f.organization_id', 'o.name as organization', 'u.email as submitter'])
        .where('f.id', '=', id)
        .forUpdate('f')
        .executeTakeFirst();
      if (!current) throw new NotFoundException();
      const change = operatorUpdate(
        {
          status: current.status as FeedbackStatus,
          priority: (current.priority as FeedbackUpdateDto['priority']) ?? null,
          awaiting_operator: current.awaiting_operator,
        },
        input,
      );
      if (!change) throw new BadRequestException('Change the status or priority, or add a reply or note.');
      const row = await tx
        .updateTable('auth.feedback')
        .set({
          ...(change.status ? { status: change.status, closed_at: change.closing ? sql`now()` : null } : {}),
          ...(change.priority ? { priority: change.priority } : {}),
          awaiting_operator: change.awaitingOperator,
          updated_at: sql`now()`,
        })
        .where('id', '=', id)
        .returning(['id', 'status', 'priority', 'awaiting_operator', 'closed_at'])
        .executeTakeFirstOrThrow();
      const event = { feedback_id: id, admin_id: admin.id, author: 'operator' as const };
      if (change.status || change.priority)
        await tx.insertInto('auth.feedback_events').values({ ...event, kind: 'change', status: change.status ?? null, priority: change.priority ?? null }).execute();
      if (input.reply) await tx.insertInto('auth.feedback_events').values({ ...event, kind: 'reply', body: input.reply }).execute();
      if (input.note) await tx.insertInto('auth.feedback_events').values({ ...event, kind: 'note', body: input.note }).execute();
      const org = current.organization_id && current.organization ? { id: current.organization_id, name: current.organization } : undefined;
      await audit(tx, 'feedback_update', admin, org, {
        feedbackId: id,
        ...(change.status ? { status: change.status } : {}),
        ...(change.priority ? { priority: change.priority } : {}),
        replied: !!input.reply,
      });
      return { row, current, change };
    });
    const { current, change, row } = result;
    if (change.notifySubmitter && current.submitter) {
      const reference = feedbackReference(id);
      void this.mailer.notice(current.submitter, `Shotclock replied to your feedback (${reference})`, [
        `There is an update on your feedback "${current.summary}".`,
        '',
        'Status: ' + statusLabels[row.status as FeedbackStatus],
        ...(input.reply ? ['', input.reply] : []),
        '',
        'See the full conversation in Shotclock: ' + this.organizer + '/feedback#your-feedback',
      ].join('\n'));
    }
    return { ...row, reference: feedbackReference(id) };
  }

  // Feedback is linked to an organization only when the submitter is its owner, an administrator or an official.
  private accessibleOrganization(userId: string, organizationId: string) {
    return this.store.db
      .selectFrom('league.organizations as o')
      .select(['o.id', 'o.name'])
      .where('o.id', '=', organizationId)
      .where((eb) =>
        eb.or([
          eb('o.owner_user_id', '=', userId),
          eb.exists(
            eb.selectFrom('league.organization_members as m').select('m.id').whereRef('m.organization_id', '=', 'o.id').where('m.user_id', '=', userId),
          ),
          eb.exists(
            eb
              .selectFrom('league.league_members as lm')
              .innerJoin('league.leagues as l', 'l.id', 'lm.league_id')
              .select('lm.id')
              .whereRef('l.organization_id', '=', 'o.id')
              .where('lm.user_id', '=', userId),
          ),
        ]),
      )
      .executeTakeFirst();
  }

  private portalLink(reference: string) {
    return this.portal ? 'Open it in Super Admin: ' + this.portal + '/feedback?reference=' + reference : 'Open Feedback in Super Admin.';
  }

  private notifyOperator(subject: string, lines: string[]) {
    if (this.notifyTo) void this.mailer.notice(this.notifyTo, subject.length > 150 ? subject.slice(0, 149) + '…' : subject, lines.join('\n'));
  }
}
