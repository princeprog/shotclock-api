import { versions } from '../privacy/privacy.dto';
import { BadRequestException, ForbiddenException, ConflictException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { DatabaseService } from '../database/database.service';
import type { DB } from '../database/db';
import { AuthMailer, type AuthEmailPurpose } from './auth-mailer.service';
import { RateLimitService } from '../common/rate-limit.service';
import { SecurityEventsService } from '../common/security-events.service';

const DAY = 86_400_000;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const normalizeEmail = (email: string) => email.trim().toLowerCase();
type User = { id: string; email: string; name: string | null; email_verified: boolean; password_hash: string };
type Session = { id: string; user_id: string; idle_expires_at: Date; absolute_expires_at: Date; revoked_at: Date | null; used_at: Date | null };
type Claims = { sub: string; sid: string; typ: string };

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly secret: string;
  private readonly dummyHash = argon2.hash(randomBytes(32).toString('hex'), { type: argon2.argon2id });
  constructor(private readonly database: DatabaseService, private readonly jwt: JwtService,
    private readonly mailer: AuthMailer, private readonly limits: RateLimitService,
    private readonly events: SecurityEventsService, config: ConfigService) {
    this.secret = config.getOrThrow<string>('AUTH_JWT_SECRET');
    if (Buffer.byteLength(this.secret) < 32) throw new Error('AUTH_JWT_SECRET must be at least 32 bytes');
  }

  private publicUser(user: User) {
    return { id: user.id, email: user.email, name: user.name, emailVerified: user.email_verified };
  }

  private deliver(email: string, purpose: AuthEmailPurpose, raw: string) {
    void this.mailer.send(email, purpose, raw).catch(() => {
      this.logger.error('Failed to deliver an authentication email');
    });
  }

  private notifyPasswordChanged(email: string) {
    this.notify(email, 'Your Shotclock password was changed', 'Your Shotclock password was just changed. If you did not make this change, reset your password right away.');
  }

  private notify(email: string, subject: string, text: string) {
    void Promise.resolve().then(() => this.mailer.notice(email, subject, text)).catch(() => {
      this.logger.error('Failed to deliver an account notice');
    });
  }

  private async issue(db: Kysely<DB> | Transaction<DB>, user: User) {
    const now = Date.now();
    const id = randomUUID();
    const refreshToken = token();
    await db.insertInto('auth.sessions').values({ id, user_id: user.id,
      idle_expires_at: new Date(now + 7 * DAY), absolute_expires_at: new Date(now + 30 * DAY) }).execute();
    await db.insertInto('auth.refresh_tokens').values({ token_hash: hash(refreshToken), session_id: id }).execute();
    return { accessToken: await this.sign(user.id, id), refreshToken, user: this.publicUser(user) };
  }

  private sign(userId: string, sessionId: string) {
    return this.jwt.signAsync({ sub: userId, sid: sessionId, typ: 'access' },
      { secret: this.secret, algorithm: 'HS256', expiresIn: '15m' });
  }

  async register(emailInput: string, password: string, name?: string) {
    const email = normalizeEmail(emailInput);
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const result = await this.database.db.transaction().execute(async (tx) => {
      const user = await tx.insertInto('auth.users').values({
        id: randomUUID(), email, password_hash: passwordHash, name: name?.trim() || null,
      }).onConflict((oc) => oc.column('email').doNothing()).returningAll().executeTakeFirst();
      if (!user) return null;
      const verification = token();
      await tx.insertInto('auth.action_tokens').values({
        token_hash: hash(verification), user_id: user.id, purpose: 'verify', expires_at: new Date(Date.now() + DAY),
      }).execute();
      return { verification, email };
    });
    if (result) this.deliver(result.email, 'verify', result.verification);
    return { message: 'If the account is eligible, an email will be sent.' };
  }

  async login(emailInput: string, password: string) {
    const user = await this.database.db.selectFrom('auth.users').selectAll()
      .where('email', '=', normalizeEmail(emailInput)).executeTakeFirst();
    const valid = await argon2.verify(user?.password_hash ?? await this.dummyHash, password);
    if (!user || !valid || !user.email_verified) {
      // The email is hashed so the log never holds addresses typed by strangers.
      await this.events.record('login_failed', { userId: user?.id ?? null, metadata: { emailHash: hash(normalizeEmail(emailInput)) } });
      throw new UnauthorizedException('Invalid email or password');
    }
    const session = await this.database.db.transaction().execute(async (tx) => {
      const current = await tx.selectFrom('auth.users').selectAll().where('id', '=', user.id).forUpdate().executeTakeFirst();
      // A concurrent password reset must not create a session from old credentials.
      if (!current || !current.email_verified || current.password_hash !== user.password_hash) throw new UnauthorizedException('Invalid email or password');
      return this.issue(tx, current);
    });
    await this.events.record('login_succeeded', { userId: user.id });
    return session;
  }

  async refresh(refreshToken: string) {
    const newToken = token();
    const result = await this.database.db.transaction().execute(async (tx) => {
      // Lock the session first so simultaneous refreshes and replays serialize.
      const row = await sql<Omit<Session, 'used_at'>>`SELECT s.id, s.user_id, s.idle_expires_at, s.absolute_expires_at,
        s.revoked_at FROM auth.refresh_tokens t JOIN auth.sessions s ON s.id = t.session_id
        WHERE t.token_hash = ${hash(refreshToken)} FOR UPDATE OF s`.execute(tx);
      const session = row.rows[0];
      if (!session) return null;
      // Re-read after acquiring the session lock: the first statement's snapshot
      // may predate another transaction that just rotated this token.
      const current = await tx.selectFrom('auth.refresh_tokens').select('used_at')
        .where('token_hash', '=', hash(refreshToken)).executeTakeFirstOrThrow();
      const now = new Date();
      const active = !session.revoked_at && session.idle_expires_at > now && session.absolute_expires_at > now;
      if (current.used_at) {
        // A response lost on the way to the browser leaves it holding the token it just spent. Within a minute,
        // and only while the token issued in its place has never been used, the retry replaces that token.
        const undelivered = active ? (await sql<{ token_hash: string }>`SELECT r.token_hash FROM auth.refresh_tokens t
          JOIN auth.refresh_tokens r ON r.session_id = t.session_id AND r.created_at = t.used_at AND r.used_at IS NULL
          WHERE t.token_hash = ${hash(refreshToken)} AND t.used_at > now() - interval '1 minute'`.execute(tx)).rows : [];
        if (undelivered.length !== 1) {
          await tx.updateTable('auth.sessions').set({ revoked_at: new Date() }).where('id', '=', session.id).execute();
          return null; // Commit revocation before throwing outside the transaction.
        }
        // Spent rather than deleted: if it was in fact delivered, presenting it after a minute, or after the chain
        // has moved past it, still counts as reuse and revokes the session.
        await tx.updateTable('auth.refresh_tokens').set({ used_at: sql<Date>`now()` }).where('token_hash', '=', undelivered[0].token_hash).execute();
      } else {
        if (!active) return null;
        // The transaction time is also the replacement's created_at, which is how a retry finds it.
        await tx.updateTable('auth.refresh_tokens').set({ used_at: sql<Date>`now()` }).where('token_hash', '=', hash(refreshToken)).execute();
      }
      await tx.insertInto('auth.refresh_tokens').values({ token_hash: hash(newToken), session_id: session.id }).execute();
      await tx.updateTable('auth.sessions').set({
        idle_expires_at: new Date(Math.min(now.getTime() + 7 * DAY, session.absolute_expires_at.getTime())),
      }).where('id', '=', session.id).execute();
      const user = await tx.selectFrom('auth.users').selectAll().where('id', '=', session.user_id).executeTakeFirstOrThrow();
      return { accessToken: await this.sign(user.id, session.id), refreshToken: newToken, user: this.publicUser(user) };
    });
    if (!result) throw new UnauthorizedException('Invalid or expired refresh token');
    return result;
  }

  private async claims(authorization?: string): Promise<Claims> {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? '');
    if (!match) throw new UnauthorizedException();
    try {
      const claims = await this.jwt.verifyAsync<Claims>(match[1], { secret: this.secret, algorithms: ['HS256'] });
      if (claims.typ !== 'access' || typeof claims.sub !== 'string' || typeof claims.sid !== 'string') throw new Error();
      return claims;
    } catch {
      throw new UnauthorizedException();
    }
  }

  private async current(authorization?: string, leagueAccess = false) {
    const claims = await this.claims(authorization);
    const now = new Date();
    const user = await this.database.db.selectFrom('auth.users as u')
      .innerJoin('auth.sessions as s', 's.user_id', 'u.id')
      .selectAll('u')
      .$if(leagueAccess, (query) => query.select((eb) => eb.exists(
        eb.selectFrom('auth.legal_acceptances as a').select('a.user_id')
          .whereRef('a.user_id', '=', 'u.id')
          .where('a.terms_version', '=', versions.termsVersion)
          .where('a.notice_version', '=', versions.noticeVersion),
      ).as('accepted')))
      .where('u.id', '=', claims.sub).where('s.id', '=', claims.sid)
      .where('s.revoked_at', 'is', null).where('s.idle_expires_at', '>', now)
      .where('s.absolute_expires_at', '>', now).executeTakeFirst();
    if (!user) throw new UnauthorizedException();
    if (leagueAccess && !user.accepted) throw new ForbiddenException('Review the current terms and privacy notice to continue.');
    return { claims, user };
  }

  // Verifies only the access token signature and expiry, for cheap per-user keys such as rate limits.
  async accessTokenUser(authorization?: string): Promise<string | null> {
    try { return (await this.claims(authorization)).sub; } catch { return null; }
  }

  async leagueUserId(authorization?: string) {
    return (await this.current(authorization, true)).user.id;
  }

  async me(authorization?: string) {
    const { user } = await this.current(authorization);
    return { user: this.publicUser(user) };
  }

  // Limited per account so a stolen session cannot be used to guess the current password.
  private async checkPassword(user: User, password: string) {
    await this.limits.enforce('password-check:' + user.id, 10, 15 * 60);
    if (!await argon2.verify(user.password_hash, password)) throw new BadRequestException('Current password is incorrect');
  }

  async updateProfile(authorization: string | undefined, name?: string | null) {
    const { user } = await this.current(authorization);
    const updated = await this.database.db.updateTable('auth.users').set({ name: name?.trim() || null, updated_at: new Date() })
      .where('id', '=', user.id).returningAll().executeTakeFirstOrThrow();
    return { user: this.publicUser(updated) };
  }

  // Other devices are signed out; the session making the change stays signed in.
  async changePassword(authorization: string | undefined, currentPassword: string, newPassword: string) {
    const { claims, user } = await this.current(authorization);
    await this.checkPassword(user, currentPassword);
    const passwordHash = await argon2.hash(newPassword, { type: argon2.argon2id });
    await this.database.db.transaction().execute(async (tx) => {
      const locked = await tx.selectFrom('auth.users').select('password_hash').where('id', '=', user.id).forUpdate().executeTakeFirstOrThrow();
      if (locked.password_hash !== user.password_hash) throw new ConflictException('Your password just changed. Sign in again.');
      await tx.updateTable('auth.users').set({ password_hash: passwordHash, updated_at: new Date() }).where('id', '=', user.id).execute();
      await tx.updateTable('auth.sessions').set({ revoked_at: new Date() })
        .where('user_id', '=', user.id).where('id', '!=', claims.sid).where('revoked_at', 'is', null).execute();
      await tx.updateTable('auth.action_tokens').set({ used_at: new Date() })
        .where('user_id', '=', user.id).where('purpose', '=', 'reset').where('used_at', 'is', null).execute();
    });
    await this.events.record('password_changed', { userId: user.id });
    this.notifyPasswordChanged(user.email);
    return { message: 'Password changed.' };
  }

  async signOutOthers(authorization?: string) {
    const { claims, user } = await this.current(authorization);
    await this.database.db.updateTable('auth.sessions').set({ revoked_at: new Date() })
      .where('user_id', '=', user.id).where('id', '!=', claims.sid).where('revoked_at', 'is', null).execute();
    await this.events.record('other_sessions_revoked', { userId: user.id });
    return { message: 'Signed out of other devices.' };
  }

  // The response is the same whether or not the address is taken, so it cannot be used to discover accounts.
  async changeEmail(authorization: string | undefined, newEmailInput: string, currentPassword: string) {
    const { user } = await this.current(authorization);
    await this.checkPassword(user, currentPassword);
    const email = normalizeEmail(newEmailInput);
    if (email === user.email) throw new BadRequestException('This is already your email');
    const taken = await this.database.db.selectFrom('auth.users').select('id').where('email', '=', email).executeTakeFirst();
    if (!taken) {
      const raw = token();
      await this.database.db.transaction().execute(async (tx) => {
        await tx.updateTable('auth.action_tokens').set({ used_at: new Date() })
          .where('user_id', '=', user.id).where('purpose', '=', 'email_change').where('used_at', 'is', null).execute();
        await tx.insertInto('auth.action_tokens').values({ token_hash: hash(raw), user_id: user.id, purpose: 'email_change', new_email: email, expires_at: new Date(Date.now() + DAY) }).execute();
      });
      this.deliver(email, 'email_change', raw);
    }
    await this.events.record('email_change_requested', { userId: user.id });
    return { message: 'Check your new email for a confirmation link.' };
  }

  async confirmEmailChange(raw: string) {
    const result = await this.database.db.transaction().execute(async (tx) => {
      const candidate = await tx.selectFrom('auth.action_tokens').select('user_id')
        .where('token_hash', '=', hash(raw)).where('purpose', '=', 'email_change').executeTakeFirst();
      if (!candidate) return null;
      const user = await tx.selectFrom('auth.users').select(['id', 'email']).where('id', '=', candidate.user_id).forUpdate().executeTakeFirst();
      const action = await tx.selectFrom('auth.action_tokens').selectAll()
        .where('token_hash', '=', hash(raw)).where('purpose', '=', 'email_change').forUpdate().executeTakeFirst();
      if (!user || !action || action.used_at || action.expires_at <= new Date() || !action.new_email) return null;
      const taken = await tx.selectFrom('auth.users').select('id').where('email', '=', action.new_email).where('id', '!=', user.id).executeTakeFirst();
      if (taken) throw new ConflictException('That email is already in use');
      await tx.updateTable('auth.action_tokens').set({ used_at: new Date() })
        .where('user_id', '=', user.id).where('purpose', '=', 'email_change').where('used_at', 'is', null).execute();
      await tx.updateTable('auth.users').set({ email: action.new_email, email_verified: true, updated_at: new Date() }).where('id', '=', user.id).execute();
      return { userId: user.id, oldEmail: user.email, newEmail: action.new_email };
    });
    if (!result) throw new BadRequestException('Invalid or expired token');
    await this.events.record('email_changed', { userId: result.userId });
    this.notify(result.oldEmail, 'Your Shotclock email was changed', `Your Shotclock sign-in email was changed to ${result.newEmail}. If you did not make this change, reset your password right away.`);
    return { message: 'Email changed.' };
  }

  async deleteAccount(authorization: string | undefined, password: string) {
    const { user } = await this.current(authorization);
    await this.checkPassword(user, password);
    await this.database.db.transaction().execute(async (tx) => {
      await tx.selectFrom('auth.users').select('id').where('id', '=', user.id).forUpdate().executeTakeFirstOrThrow();
      const organization = await tx.selectFrom('league.organizations').select('id').where('owner_user_id', '=', user.id).executeTakeFirst();
      if (organization) throw new ConflictException('Contact the administrator to transfer your organizations first');
      await tx.updateTable('league.players').set({ user_id: null }).where('user_id', '=', user.id).execute();
      await tx.deleteFrom('league.league_members').where('user_id', '=', user.id).execute();
      await tx.deleteFrom('auth.users').where('id', '=', user.id).execute();
    });
    // The user row is gone, so the account ID is kept in metadata for the audit trail.
    await this.events.record('account_deleted', { metadata: { accountId: user.id } });
    return { message: 'Account deleted.' };
  }

  async logout(authorization?: string, refreshToken?: string) {
    if (refreshToken) {
      await sql`UPDATE auth.sessions SET revoked_at = now() WHERE id IN
        (SELECT session_id FROM auth.refresh_tokens WHERE token_hash = ${hash(refreshToken)})`.execute(this.database.db);
      return;
    }
    const claims = await this.claims(authorization);
    await this.database.db.updateTable('auth.sessions').set({ revoked_at: new Date() })
      .where('id', '=', claims.sid).where('user_id', '=', claims.sub).execute();
  }

  async sendAction(emailInput: string, purpose: 'verify' | 'reset') {
    const email = normalizeEmail(emailInput);
    const result = await this.database.db.transaction().execute(async (tx) => {
      const user = await tx.selectFrom('auth.users').selectAll().where('email', '=', email).forUpdate().executeTakeFirst();
      if (!user || (purpose === 'verify' && user.email_verified)) return null;
      const raw = token();
      await tx.updateTable('auth.action_tokens').set({ used_at: new Date() })
        .where('user_id', '=', user.id).where('purpose', '=', purpose).where('used_at', 'is', null).execute();
      await tx.insertInto('auth.action_tokens').values({ token_hash: hash(raw), user_id: user.id, purpose,
        expires_at: new Date(Date.now() + (purpose === 'verify' ? DAY : 60 * 60_000)) }).execute();
      return raw;
    });
    if (result) this.deliver(email, purpose, result);
    return { message: 'If the account is eligible, an email will be sent.' };
  }

  async consumeAction(raw: string, purpose: 'verify' | 'reset', password?: string) {
    const passwordHash = password ? await argon2.hash(password, { type: argon2.argon2id }) : undefined;
    const success = await this.database.db.transaction().execute(async (tx) => {
      const candidate = await tx.selectFrom('auth.action_tokens').select('user_id')
        .where('token_hash', '=', hash(raw)).where('purpose', '=', purpose).executeTakeFirst();
      if (!candidate) return null;
      // Keep the same user-then-token lock order as sendAction.
      const owner = await tx.selectFrom('auth.users').select(['id', 'email']).where('id', '=', candidate.user_id).forUpdate().executeTakeFirst();
      const action = await tx.selectFrom('auth.action_tokens').selectAll()
        .where('token_hash', '=', hash(raw)).where('purpose', '=', purpose).forUpdate().executeTakeFirst();
      if (!action || action.used_at || action.expires_at <= new Date()) return null;
      await tx.updateTable('auth.action_tokens').set({ used_at: new Date() })
        .where('user_id', '=', action.user_id).where('purpose', '=', purpose).where('used_at', 'is', null).execute();
      if (purpose === 'verify') {
        await tx.updateTable('auth.users').set({ email_verified: true, updated_at: new Date() })
          .where('id', '=', action.user_id).execute();
      } else {
        await tx.updateTable('auth.users').set({ password_hash: passwordHash!, updated_at: new Date() })
          .where('id', '=', action.user_id).execute();
        await tx.updateTable('auth.sessions').set({ revoked_at: new Date() }).where('user_id', '=', action.user_id).execute();
      }
      return owner ?? null;
    });
    if (!success) throw new BadRequestException('Invalid or expired token');
    if (purpose === 'reset') {
      await this.events.record('password_reset', { userId: success.id });
      this.notifyPasswordChanged(success.email);
    }
    return { message: purpose === 'verify' ? 'Email verified.' : 'Password reset.' };
  }
}
