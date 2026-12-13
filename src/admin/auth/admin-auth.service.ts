import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  CanActivate,
  ExecutionContext,
  createParamDecorator,
} from '@nestjs/common';
import { randomBytes, createHash } from 'node:crypto';
import * as argon2 from 'argon2';
import type { Request } from 'express';
import { DatabaseService } from '../../database/database.service';
import { audit, type AdminSession } from '../audit';
import { RateLimitService } from '../../common/rate-limit.service';

const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const minutes = (n: number) => new Date(Date.now() + n * 60_000);
const credentials = () => new UnauthorizedException('Invalid email or password');

export function requireRecent(session: AdminSession) {
  if (session.confirmedAt < minutes(-5))
    throw new ForbiddenException({ code: 'REAUTH_REQUIRED', message: 'Confirm your password to continue.' });
}

@Injectable()
export class AdminAuthService {
  private readonly dummy = argon2.hash(randomBytes(32));
  constructor(
    private readonly store: DatabaseService,
    private readonly limits: RateLimitService,
  ) {}
  async login(input: string, password: string) {
    const account = await this.store.db
      .selectFrom('auth.admin_accounts')
      .selectAll()
      .where('email', '=', input.trim().toLowerCase())
      .executeTakeFirst();
    const valid = await argon2.verify(account?.password_hash ?? (await this.dummy), password);
    if (!valid || !account?.enabled) {
      await audit(this.store.db, 'admin_login_failed', account ?? null);
      throw credentials();
    }
    const { id, email, name } = account;
    const admin = { id, email, name };
    const token = randomBytes(32).toString('base64url');
    return this.store.db.transaction().execute(async (tx) => {
      const changed = await tx
        .updateTable('auth.admin_accounts')
        .set({ last_login_at: new Date() })
        .where('id', '=', id)
        .where('enabled', '=', true)
        .where('password_hash', '=', account.password_hash)
        .executeTakeFirst();
      if (!changed.numUpdatedRows) throw credentials();
      await tx
        .insertInto('auth.admin_sessions')
        .values({
          admin_id: id,
          token_hash: digest(token),
          idle_expires_at: minutes(30),
          absolute_expires_at: minutes(720),
        })
        .execute();
      await audit(tx, 'admin_login', admin);
      return { token, admin };
    });
  }
  async authenticate(header?: string): Promise<AdminSession> {
    const token = header?.match(/^Bearer ([\w-]{43})$/)?.[1];
    if (!token) throw new UnauthorizedException();
    const now = new Date();
    const row = await this.store.db
      .updateTable('auth.admin_sessions as s')
      .from('auth.admin_accounts as a')
      .set({ last_active_at: now, idle_expires_at: minutes(30) })
      .whereRef('a.id', '=', 's.admin_id')
      .where('a.enabled', '=', true)
      .where('s.token_hash', '=', digest(token))
      .where('s.revoked_at', 'is', null)
      .where('s.idle_expires_at', '>', now)
      .where('s.absolute_expires_at', '>', now)
      .returning(['a.id', 'a.email', 'a.name', 's.id as sessionId', 's.confirmed_at as confirmedAt'])
      .executeTakeFirst();
    if (!row) throw new UnauthorizedException();
    const { sessionId, confirmedAt, ...admin } = row;
    return { sessionId, confirmedAt, admin };
  }
  async confirm(session: AdminSession, current: string, next?: string) {
    const { admin, sessionId } = session;
    await this.limits.enforce('admin-password:' + admin.id, 10, 900);
    const row = await this.store.db
      .selectFrom('auth.admin_accounts')
      .select('password_hash')
      .where('id', '=', admin.id)
      .executeTakeFirstOrThrow();
    if (!(await argon2.verify(row.password_hash, current))) throw new ForbiddenException('Incorrect password');
    const hash = next ? await argon2.hash(next, { type: argon2.argon2id }) : null;
    return this.store.db.transaction().execute(async (tx) => {
      const account = await tx
        .selectFrom('auth.admin_accounts')
        .select('id')
        .where('id', '=', admin.id)
        .where('password_hash', '=', row.password_hash)
        .where('enabled', '=', true)
        .forUpdate()
        .executeTakeFirst();
      if (!account) throw new UnauthorizedException();
      const active = await tx
        .updateTable('auth.admin_sessions')
        .set({ confirmed_at: new Date() })
        .where('id', '=', sessionId)
        .where('revoked_at', 'is', null)
        .executeTakeFirst();
      if (!active.numUpdatedRows) throw new UnauthorizedException();
      if (hash) {
        await tx
          .updateTable('auth.admin_accounts')
          .set({ password_hash: hash, updated_at: new Date() })
          .where('id', '=', admin.id)
          .execute();
        await tx
          .updateTable('auth.admin_sessions')
          .set({ revoked_at: new Date() })
          .where('admin_id', '=', admin.id)
          .where('id', '!=', sessionId)
          .where('revoked_at', 'is', null)
          .execute();
      }
      await audit(tx, hash ? 'admin_password_changed' : 'admin_reauthenticated', admin);
      return { ok: true };
    });
  }
  revoke({ admin, sessionId }: AdminSession, others: boolean) {
    return this.store.db.transaction().execute(async (tx) => {
      await tx
        .updateTable('auth.admin_sessions')
        .set({ revoked_at: new Date() })
        .where('admin_id', '=', admin.id)
        .where('id', others ? '!=' : '=', sessionId)
        .where('revoked_at', 'is', null)
        .execute();
      await audit(tx, others ? 'admin_other_sessions_revoked' : 'admin_logout', admin);
      return { ok: true };
    });
  }
}

type AdminRequest = Request & { adminSession: AdminSession };
export const Session = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AdminRequest>().adminSession,
);
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private auth: AdminAuthService) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<AdminRequest>();
    req.adminSession = await this.auth.authenticate(req.headers.authorization);
    return true;
  }
}
