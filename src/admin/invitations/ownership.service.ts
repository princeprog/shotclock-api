import { StaffService, releaseManagement } from '../../league/staff.service';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import * as argon2 from 'argon2';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { DB, LeagueOrganizationInvitations } from '../../database/db';
import { DatabaseService } from '../../database/database.service';
import { AuthMailer } from '../../auth/auth-mailer.service';
import { RateLimitService } from '../../common/rate-limit.service';
import { ScorekeepersService } from '../../league/scorekeepers.service';
import { audit, type Admin } from '../audit';
import { required } from '../admin.dto';

type Invite = Selectable<LeagueOrganizationInvitations>;
type Recipient = { id: string; email: string; emailVerified: boolean };
type Details = { name: string; password: string };
const table = 'league.organization_invitations';
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const expires = () => new Date(Date.now() + 7 * 86400000);
export const invitationStatus = sql<string>`case when accepted_at is not null then 'accepted' when revoked_at is not null then 'revoked' when expires_at <= now() then 'expired' else 'pending' end`;
function status(i: Invite) {
  return i.accepted_at ? 'accepted' : i.revoked_at ? 'revoked' : i.expires_at <= new Date() ? 'expired' : 'pending';
}
function view(i: Invite) {
  return {
    id: i.id,
    type: i.type,
    email: i.email,
    organizationName: i.organization_name,
    organizationId: i.organization_id,
    createdAt: i.created_at,
    expiresAt: i.expires_at,
    status: status(i),
    deliveryStatus: i.delivery_status,
  };
}
async function lockedOrg(tx: Transaction<DB>, id: string) {
  const row = await tx
    .selectFrom('league.organizations')
    .selectAll()
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!row || row.archived_at) throw new ConflictException('Organization is unavailable');
  return row;
}
async function unique<T>(request: Promise<T>) {
  try {
    return await request;
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new ConflictException('An invitation is already pending');
    throw error;
  }
}

@Injectable()
export class OwnershipService {
  constructor(
    private store: DatabaseService,
    private mailer: AuthMailer,
    private limits: RateLimitService,
    private scoring: ScorekeepersService,
    private staff: StaffService,
  ) {}
  private get db() {
    return this.store.db;
  }
  async issue(admin: Admin, input: string, target: { organizationId: string } | { organizationName: string }) {
    await this.limits.enforce('admin-invite:' + admin.id, 60, 3600);
    const token = newToken(),
      email = input.trim().toLowerCase();
    const invitation = await unique(
      this.db.transaction().execute(async (tx) => {
        const org = 'organizationId' in target ? await lockedOrg(tx, target.organizationId) : null;
        const name = 'organizationName' in target ? required(target.organizationName) : org!.name;
        if (org) await this.checkRecipient(tx, org.owner_user_id, email);
        // The partial indexes include expired rows until their slot is reclaimed.
        let old = tx
          .updateTable(table)
          .set({ revoked_at: new Date() })
          .where('accepted_at', 'is', null)
          .where('revoked_at', 'is', null)
          .where('expires_at', '<=', new Date());
        old = org
          ? old.where('organization_id', '=', org.id).where('type', '=', 'transfer')
          : old
              .where('type', '=', 'onboarding')
              .where('email', '=', email)
              .where(sql<boolean>`lower(organization_name)=lower(${name})`);
        await old.execute();
        const row = await tx
          .insertInto(table)
          .values({
            type: org ? 'transfer' : 'onboarding',
            email,
            organization_name: name,
            organization_id: org?.id,
            expected_owner_id: org?.owner_user_id,
            issued_by: admin.id,
            token_hash: hash(token),
            expires_at: expires(),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await audit(
          tx,
          org ? 'transfer_started' : 'organization_invited',
          admin,
          { id: org?.id, name },
          { invitationId: row.id },
        );
        return row;
      }),
    );
    return this.send(invitation, token);
  }
  private async checkRecipient(tx: Transaction<DB>, owner: string, email: string) {
    const previous = await tx
      .selectFrom('auth.users')
      .select('email')
      .where('id', '=', owner)
      .executeTakeFirstOrThrow();
    if (previous.email.toLowerCase() === email)
      throw new ConflictException('This person already owns the organization');
    return previous.email;
  }
  private async send(invitation: Invite, token: string) {
    const delivered = await this.mailer
      .sendOwnership(invitation.email, invitation.organization_name, token, invitation.type === 'transfer')
      .catch(() => false);
    const updated = await this.db
      .updateTable(table)
      .set({ delivery_status: delivered ? 'sent' : 'failed', delivery_attempt_at: new Date() })
      .where('id', '=', invitation.id)
      .where('token_hash', '=', hash(token))
      .returningAll()
      .executeTakeFirst();
    if (!updated) throw new ConflictException('This invitation was replaced');
    return view(updated);
  }
  async change(admin: Admin, id: string, action: 'resend' | 'revoke', address?: string) {
    await this.limits.enforce('admin-invite:' + admin.id, 60, 3600);
    const token = newToken();
    const row = await unique(
      this.db.transaction().execute(async (tx) => {
        const item = await tx.selectFrom(table).selectAll().where('id', '=', id).executeTakeFirst();
        if (!item) throw new NotFoundException();
        const org = item.organization_id && item.type === 'transfer' ? await lockedOrg(tx, item.organization_id) : null;
        const current = await tx
          .selectFrom(table)
          .selectAll()
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        if (current.accepted_at || current.revoked_at || current.token_hash !== item.token_hash)
          throw new ConflictException('This invitation is no longer available');
        const email = address?.trim().toLowerCase() ?? current.email;
        if (action === 'resend' && item.type === 'transfer') {
          if (!org || org.owner_user_id !== current.expected_owner_id)
            throw new ConflictException('Ownership has changed');
          await this.checkRecipient(tx, org.owner_user_id, email);
        }
        const updated = await tx
          .updateTable(table)
          .set(
            action === 'revoke'
              ? { revoked_at: new Date() }
              : {
                  email,
                  organization_name: org?.name ?? current.organization_name,
                  token_hash: hash(token),
                  expires_at: expires(),
                  delivery_status: 'pending',
                  delivery_attempt_at: null,
                },
          )
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
        await audit(
          tx,
          action === 'revoke' ? 'invitation_revoked' : 'invitation_resent',
          admin,
          { name: updated.organization_name, id: updated.organization_id },
          { invitationId: id, type: item.type },
        );
        return updated;
      }),
    );
    return action === 'resend' ? this.send(row, token) : view(row);
  }
  async lookup(token: string) {
    const i = await this.db.selectFrom(table).selectAll().where('token_hash', '=', hash(token)).executeTakeFirst();
    if (!i) return (await this.staff.lookup(token)) ?? this.scoring.lookup(token);
    const user = await this.db.selectFrom('auth.users').select('id').where('email', '=', i.email).executeTakeFirst();
    return {
      type: i.type,
      email: i.email,
      organizationName: i.organization_name,
      status: status(i),
      accountExists: !!user,
    };
  }
  async accept(token: string, recipient: Recipient | Details) {
    const isNew = 'password' in recipient;
    const invitation = await this.lookup(token);
    if (invitation.status !== 'pending') throw new ConflictException('This invitation is ' + invitation.status);
    if (isNew && invitation.accountExists) throw new ConflictException('Sign in with the invited account');
    const passwordHash = isNew ? await argon2.hash(recipient.password, { type: argon2.argon2id }) : null;
    const result = await this.db.transaction().execute(async (tx) => {
      let user: Recipient;
      if ('password' in recipient) {
        const created = await tx
          .insertInto('auth.users')
          .values({
            id: randomUUID(),
            email: invitation.email,
            name: required(recipient.name),
            email_verified: true,
            password_hash: passwordHash!,
          })
          .onConflict((c) => c.column('email').doNothing())
          .returning(['id', 'email', 'email_verified as emailVerified'])
          .executeTakeFirst();
        if (!created) throw new ConflictException('Sign in with the invited account');
        user = created;
      } else {
        user = await tx
          .selectFrom('auth.users')
          .select(['id', 'email', 'email_verified as emailVerified'])
          .where('id', '=', recipient.id)
          .forUpdate()
          .executeTakeFirstOrThrow();
      }
      if (!user.emailVerified || user.email.toLowerCase() !== invitation.email)
        throw new ConflictException('Sign in with the verified invited email');
      if (invitation.type === 'staff') return { body: await this.staff.accept(tx, token, user) };
      if (invitation.type === 'scorekeeper') {
        const accepted = await this.scoring.accept(user, token, tx);
        return { body: { ...accepted, type: 'scorekeeper' } };
      }
      // Use the same organization-before-invitation lock order as archive and resend.
      const candidate = await tx
        .selectFrom(table)
        .select('organization_id')
        .where('token_hash', '=', hash(token))
        .executeTakeFirst();
      const org = candidate?.organization_id ? await lockedOrg(tx, candidate.organization_id) : null;
      const i = await tx
        .selectFrom(table)
        .selectAll()
        .where('token_hash', '=', hash(token))
        .forUpdate()
        .executeTakeFirst();
      if (!i || i.email !== user.email || status(i) !== 'pending')
        throw new ConflictException('This invitation is no longer available');
      let previous: string | undefined;
      let organizationId: string;
      if (i.type === 'transfer') {
        if (!org || org.owner_user_id !== i.expected_owner_id) throw new ConflictException('Ownership has changed');
        previous = await this.checkRecipient(tx, org.owner_user_id, user.email);
        await tx
          .updateTable('league.organizations')
          .set({ owner_user_id: user.id, updated_at: new Date() })
          .where('id', '=', org.id)
          .execute();
        // Do not leave a redundant administrator grant behind if an admin becomes the owner.
        await tx.deleteFrom('league.organization_members').where('organization_id', '=', org.id).where('user_id', '=', user.id).execute();
        await tx.updateTable('league.organization_staff_invitations').set({ revoked_at: new Date() })
          .where('organization_id', '=', org.id).where('accepted_at', 'is', null).where('revoked_at', 'is', null).execute();
        await releaseManagement(tx, org.id, org.owner_user_id);
        organizationId = org.id;
      } else {
        const created = await tx
          .insertInto('league.organizations')
          .values({ name: i.organization_name, owner_user_id: user.id })
          .returning('id')
          .executeTakeFirstOrThrow();
        organizationId = created.id;
      }
      await tx
        .updateTable(table)
        .set({ accepted_at: new Date(), accepted_by: user.id, organization_id: organizationId })
        .where('id', '=', i.id)
        .execute();
      const name = org?.name ?? i.organization_name;
      await audit(
        tx,
        previous ? 'ownership_transferred' : 'organization_created',
        { userId: user.id, email: user.email },
        { id: organizationId, name },
        { invitationId: i.id, previousOwnerId: i.expected_owner_id },
      );
      return { body: { type: i.type, organizationId }, previous, email: user.email, name };
    });
    if (result.previous) {
      for (const address of [result.previous, result.email]) {
        await this.mailer.notice(
          address,
          'Shotclock ownership changed',
          `Ownership of ${result.name} has been transferred.`,
        );
      }
    }
    return result.body;
  }
}
