import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'kysely';
import { audit, type Admin } from '../admin/audit';
import { AuthMailer } from '../auth/auth-mailer.service';
import { mailbox, portalOrigin } from '../common/operator-settings';
import { DatabaseService } from '../database/database.service';
import { errorReference, referencePrefix, type ErrorReport } from './error-report';
import type { ErrorQuery } from './monitoring.dto';

const PAGE_SIZE = 20;
const HOUR = 3_600_000;
const ALERTS_PER_HOUR = 20;

export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class ErrorEventsService {
  private readonly logger = new Logger('ErrorMonitor');
  private readonly startedAt = new Date();
  private readonly alertTo?: string;
  private readonly portal?: string;
  private readonly release: string | null;
  private readonly alerted = new Map<string, number>();
  private sent: number[] = [];
  private failureAlertAt = 0;

  constructor(
    private readonly store: DatabaseService,
    private readonly mailer: AuthMailer,
    config: ConfigService,
  ) {
    this.alertTo = mailbox(config.get<string>('ERROR_ALERT_EMAIL'), 'ERROR_ALERT_EMAIL');
    this.portal = portalOrigin(config.get<string>('ADMIN_PORTAL_URL'), config.get<string>('NODE_ENV') === 'production');
    this.release = config.get<string>('SHOTCLOCK_RELEASE')?.trim().slice(0, 64) || null;
  }

  /** Adds the error to its group and alerts the operator about new or returning groups. Never throws. */
  async record(report: ErrorReport): Promise<void> {
    let outcome: { inserted: boolean; reopened: boolean; count: number };
    try {
      const { rows } = await withTimeout(
        sql<{ inserted: boolean; reopened: boolean; count: number }>`
          WITH previous AS (SELECT resolved_at FROM auth.error_events WHERE fingerprint = ${report.fingerprint})
          INSERT INTO auth.error_events AS e (fingerprint, source, name, message, route, status, stack)
          VALUES (${report.fingerprint}, ${report.source}, ${report.name}, ${report.message}, ${report.route}, ${report.status}, ${report.stack})
          ON CONFLICT (fingerprint) DO UPDATE SET
            count = least(e.count + 1, 2147483647), last_seen_at = now(), message = excluded.message,
            status = excluded.status, stack = coalesce(excluded.stack, e.stack), resolved_at = NULL, resolved_by = NULL
          RETURNING (xmax = 0) AS inserted, (SELECT resolved_at FROM previous) IS NOT NULL AS reopened, count
        `.execute(this.store.db),
        5000,
      );
      outcome = rows[0];
    } catch {
      this.logger.error(`Could not store error group ${report.reference}`);
      if (Date.now() - this.failureAlertAt > HOUR / 2) {
        this.failureAlertAt = Date.now();
        this.notify('[Shotclock] Errors could not be recorded', [
          'The API could not save an error to the database. The database may be unavailable.',
          '',
          ...this.describe(report),
          '',
          'Check /health/ready and the API logs. Further alerts like this are paused for 30 minutes.',
        ]);
      }
      return;
    }
    if ((outcome.inserted || outcome.reopened) && this.allow(report.fingerprint, outcome.reopened)) {
      this.notify(`[Shotclock] ${outcome.reopened ? 'Error returned' : 'New error'}: ${report.name} (${report.reference})`, [
        outcome.reopened ? 'An error marked as resolved happened again.' : 'Shotclock recorded a new kind of error.',
        '',
        ...this.describe(report),
        'Occurrences: ' + outcome.count,
        '',
        this.portal
          ? 'Review it in Super Admin: ' + this.portal + '/system?reference=' + report.reference
          : 'Review it in Super Admin under System.',
      ]);
    }
  }

  async databaseReady() {
    try {
      await withTimeout(sql`SELECT 1`.execute(this.store.db), 2000);
      return true;
    } catch {
      return false;
    }
  }

  async list({ page, status, source, reference }: ErrorQuery) {
    let query = this.store.db
      .selectFrom('auth.error_events as e')
      .leftJoin('auth.admin_accounts as a', 'a.id', 'e.resolved_by')
      .select([
        'e.id',
        'e.fingerprint',
        'e.source',
        'e.name',
        'e.message',
        'e.route',
        'e.status',
        'e.stack',
        'e.count',
        'e.first_seen_at',
        'e.last_seen_at',
        'e.resolved_at',
        'a.name as resolved_by',
      ]);
    if (status === 'open') query = query.where('e.resolved_at', 'is', null);
    if (status === 'resolved') query = query.where('e.resolved_at', 'is not', null);
    if (source) query = query.where('e.source', '=', source);
    const prefix = reference && referencePrefix(reference);
    if (prefix) query = query.where('e.fingerprint', 'like', prefix + '%');
    const rows = await query
      .orderBy('e.last_seen_at', 'desc')
      .orderBy('e.id')
      .offset((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE + 1)
      .execute();
    return {
      items: rows.slice(0, PAGE_SIZE).map(({ fingerprint, ...row }) => ({ ...row, reference: errorReference(fingerprint) })),
      hasMore: rows.length > PAGE_SIZE,
    };
  }

  resolve(admin: Admin, id: string) {
    return this.store.db.transaction().execute(async (tx) => {
      const row = await tx
        .updateTable('auth.error_events')
        .set({ resolved_at: new Date(), resolved_by: admin.id })
        .where('id', '=', id)
        .where('resolved_at', 'is', null)
        .returning(['id', 'fingerprint', 'resolved_at'])
        .executeTakeFirst();
      if (!row) {
        const exists = await tx.selectFrom('auth.error_events').select('id').where('id', '=', id).executeTakeFirst();
        if (!exists) throw new NotFoundException();
        throw new ConflictException('This error is already resolved.');
      }
      const reference = errorReference(row.fingerprint);
      await audit(tx, 'error_resolve', admin, undefined, { errorId: row.id, reference });
      return { id: row.id, reference, resolvedAt: row.resolved_at };
    });
  }

  // The runtime role may lack SELECT on the migration table; that is reported as unknown.
  async system() {
    const begin = performance.now();
    const ok = await this.databaseReady();
    const latencyMs = ok ? Math.round(performance.now() - begin) : null;
    const latestMigration = ok
      ? await sql<{ name: string | null }>`SELECT max(name) AS name FROM kysely_migration`
          .execute(this.store.db)
          .then((result) => result.rows[0]?.name ?? null, () => null)
      : null;
    const openErrors = ok
      ? await this.store.db
          .selectFrom('auth.error_events')
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .where('resolved_at', 'is', null)
          .executeTakeFirstOrThrow()
          .then((row) => Number(row.count), () => null)
      : null;
    return {
      checkedAt: new Date().toISOString(),
      database: { ok, latencyMs },
      latestMigration,
      startedAt: this.startedAt.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      release: this.release,
      openErrors,
    };
  }

  private describe(report: ErrorReport) {
    return [
      'Reference: ' + report.reference,
      'Source: ' + (report.source === 'api' ? 'API' : 'Organizer app'),
      'Where: ' + report.route,
      'Error: ' + report.name + ': ' + report.message,
      ...(report.status ? ['Status: ' + report.status] : []),
    ];
  }

  // At most one new-group alert per group per hour and twenty alerts in total, so a failing release cannot
  // flood the inbox. A group returning after the operator resolved it is always worth an alert within that cap.
  private allow(fingerprint: string, reopened: boolean) {
    const now = Date.now();
    this.sent = this.sent.filter((at) => now - at < HOUR);
    if (this.sent.length >= ALERTS_PER_HOUR || (!reopened && now - (this.alerted.get(fingerprint) ?? 0) < HOUR)) return false;
    for (const [key, at] of this.alerted) if (now - at >= HOUR) this.alerted.delete(key);
    this.alerted.set(fingerprint, now);
    this.sent.push(now);
    return true;
  }

  private notify(subject: string, lines: string[]) {
    if (this.alertTo) void this.mailer.notice(this.alertTo, subject, lines.join('\n'));
  }
}
