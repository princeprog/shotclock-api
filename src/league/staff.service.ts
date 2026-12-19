import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../database/db';
import { DatabaseService } from '../database/database.service';
import { AuthMailer } from '../auth/auth-mailer.service';
import { RateLimitService } from '../common/rate-limit.service';
import { paginationMeta } from '../common/pagination';
import { canManage, logActivity } from './organization-access';
import { requireActiveOrganization } from './league.service';

const invitations = 'league.organization_staff_invitations';
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
type Tx = Transaction<DB>;

// Losing management access must not interrupt a separately granted official assignment.
// Keep clock anchors intact so the next operator can recover the venue reading.
export async function releaseManagement(tx: Tx, org: string, user: string) {
  await sql`
    with affected as (
      select g.id, coalesce(m.role in ('scorekeeper','statistician'), false) as score,
        coalesce(m.role in ('scorekeeper','timekeeper'), false) as clock
      from league.games g join league.seasons s on s.id=g.season_id
      join league.leagues l on l.id=s.league_id
      left join league.league_members m on m.league_id=l.id and m.user_id=${user}
      where l.organization_id=${org} and g.status='live'
    ), changed as (
      update league.game_live_states ls set
        scorer_claim_id=case when scorer_user_id=${user} and not a.score then gen_random_uuid() else scorer_claim_id end,
        scorer_device_id=case when scorer_user_id=${user} and not a.score then null else scorer_device_id end,
        scorer_seen_at=case when scorer_user_id=${user} and not a.score then null else scorer_seen_at end,
        scorer_user_id=case when scorer_user_id=${user} and not a.score then null else scorer_user_id end,
        clock_device_id=case when clock_user_id=${user} and not a.clock then null else clock_device_id end,
        clock_seen_at=case when clock_user_id=${user} and not a.clock then null else clock_seen_at end,
        clock_epoch=clock_epoch + case when clock_user_id=${user} and not a.clock then 1 else 0 end,
        clock_revision=clock_revision + case when clock_user_id=${user} and not a.clock then 1 else 0 end,
        clock_changed_at=case when clock_user_id=${user} and not a.clock then now() else clock_changed_at end,
        clock_user_id=case when clock_user_id=${user} and not a.clock then null else clock_user_id end,
        version=version+1, updated_at=now()
      from affected a where ls.game_id=a.id returning ls.game_id
    ) select pg_notify('game_live', game_id::text) from changed
  `.execute(tx);
}

@Injectable()
export class StaffService {
  constructor(private store: DatabaseService, private mailer: AuthMailer, private limits: RateLimitService) {}
  private get db() { return this.store.db; }

  private async access(id: string, user: string, ownerOnly: boolean, tx?: Tx) {
    const query = (tx ?? this.db).selectFrom('league.organizations as o')
      .select(['o.id','o.name','o.owner_user_id','o.suspended_at'])
      .where('o.id','=',id).where('o.archived_at','is',null).where(canManage(user, 'o.id', !!tx));
    const org = requireActiveOrganization(await (tx ? query.forUpdate('o') : query).executeTakeFirst());
    if (ownerOnly && user !== org.owner_user_id) throw new ForbiddenException('Only the owner can manage staff.');
    return org;
  }

  async list(id: string, user: string) {
    await this.access(id, user, true);
    const members = await this.db.selectFrom('league.organization_members as m')
      .innerJoin('auth.users as u','u.id','m.user_id').where('m.organization_id','=',id)
      .select(['m.id','m.user_id as userId','u.name','u.email','m.created_at as createdAt']).orderBy('u.email').execute();
    const pending = await this.db.selectFrom(invitations)
      .select(['id','email','created_at as createdAt','expires_at as expiresAt','delivery_status as deliveryStatus'])
      .where('organization_id','=',id).where('revoked_at','is',null).where('accepted_at','is',null).orderBy('email').execute();
    return { members, invitations: pending.map(i => ({ ...i, status: i.expiresAt <= new Date() ? 'expired' : 'pending' })) };
  }

  async activity(id: string, user: string, page = 1, pageSize = 20) {
    await this.access(id, user, false);
    const query = this.db.selectFrom('league.organization_activity_logs as a').where('a.organization_id','=',id);
    const count = await query.select(sql<number>`count(*)::int`.as('total')).executeTakeFirstOrThrow();
    const meta = paginationMeta(count.total, page, pageSize);
    const items = await query.leftJoin('auth.users as u','u.id','a.actor_id')
      .select(['a.id','a.action','a.created_at as createdAt','a.record_id as recordId','u.name as actorName'])
      .orderBy('a.created_at','desc').orderBy('a.id','desc').limit(pageSize).offset((meta.page - 1) * pageSize).execute();
    return { ...meta, items };
  }

  async issue(id: string, user: string, input: {email: string} | {inviteId: string}) {
    await this.limits.enforce(`staff-invite:${user}`, 20, 3600);
    const token = randomBytes(32).toString('base64url');
    const { invite, org } = await this.db.transaction().execute(async tx => {
      const org = await this.access(id, user, true, tx);
      const pending = tx.selectFrom(invitations).select(['id','email']).where('organization_id','=',id)
        .where('accepted_at','is',null).where('revoked_at','is',null).forUpdate();
      const existing = await ('inviteId' in input ? pending.where('id','=',input.inviteId)
        : pending.where('email','=',input.email.trim().toLowerCase())).executeTakeFirst();
      if ('inviteId' in input && !existing) throw new NotFoundException();
      if ('email' in input && existing) throw new ConflictException('Use Resend for this pending invitation.');
      const email = 'email' in input ? input.email.trim().toLowerCase() : existing!.email;
      const recipient = await tx.selectFrom('auth.users').select('id').where('email','=',email).executeTakeFirst();
      if (recipient?.id === user) throw new BadRequestException('The owner already manages this organization.');
      if (recipient && await tx.selectFrom('league.organization_members').select('id').where('organization_id','=',id)
        .where('user_id','=',recipient.id).executeTakeFirst()) throw new ConflictException('Already an administrator.');
      const values = { email, organization_id: id, invited_by: user, token_hash: digest(token),
        expires_at: new Date(Date.now() + 7 * 86400000), delivery_status: 'pending' };
      const invite = existing
        ? await tx.updateTable(invitations).set(values).where('id', '=', existing.id).returning(['id', 'email']).executeTakeFirstOrThrow()
        : await tx.insertInto(invitations).values(values).returning(['id', 'email']).executeTakeFirstOrThrow();
      await logActivity(tx,id,user,existing ? 'staff.resent' : 'staff.invited',invite.id);
      return { invite, org };
    });
    const sent = await this.mailer.sendStaff(invite.email, org.name, token);
    const deliveryStatus = sent ? 'sent' : 'failed';
    await this.db.updateTable(invitations).set({delivery_status:deliveryStatus}).where('id','=',invite.id)
      .where('token_hash','=',digest(token)).execute();
    return { id: invite.id, deliveryStatus };
  }

  async revoke(id: string, user: string, invite: string) {
    return this.db.transaction().execute(async tx => {
      await this.access(id,user,true,tx);
      const row = await tx.updateTable(invitations).set({ revoked_at:new Date() }).where('id','=',invite)
        .where('organization_id','=',id).where('accepted_at','is',null).where('revoked_at','is',null).returning('id').executeTakeFirst();
      if (!row) throw new NotFoundException();
      await logActivity(tx,id,user,'staff.cancelled',invite);
      return { revoked:true };
    });
  }

  async remove(id: string, user: string, member: string) {
    return this.db.transaction().execute(async tx => {
      await this.access(id,user,true,tx);
      const row = await tx.deleteFrom('league.organization_members').where('organization_id','=',id)
        .where('id','=',member).returning('user_id').executeTakeFirst();
      if (!row) throw new NotFoundException();
      await releaseManagement(tx,id,row.user_id);
      await logActivity(tx,id,user,'staff.removed',member);
      return { removed:true };
    });
  }

  async lookup(token: string) {
    const i = await this.db.selectFrom('league.organization_staff_invitations as i')
      .innerJoin('league.organizations as o','o.id','i.organization_id').leftJoin('auth.users as u','u.email','i.email')
      .where('i.token_hash','=',digest(token))
      .select(['i.email','i.accepted_at','i.revoked_at','i.expires_at','o.archived_at','o.suspended_at','o.name','u.id']).executeTakeFirst();
    if (!i) return null;
    const status = i.accepted_at ? 'accepted' : i.revoked_at || i.archived_at ? 'revoked' :
      i.expires_at <= new Date() ? 'expired' : i.suspended_at ? 'suspended' : 'pending';
    return { type:'staff', role:'admin', organizationName:i.name, email:i.email, status, accountExists:!!i.id };
  }

  // The invitation controller verifies the recipient's email and creates the account in this same transaction.
  async accept(tx: Tx, token: string, recipient: {id:string; email:string}) {
    const hash = digest(token);
    const candidate = await tx.selectFrom(invitations).select('organization_id').where('token_hash','=',hash).executeTakeFirst();
    if (!candidate) throw new ConflictException('This invitation is no longer available.');
    const id = candidate.organization_id;
    const org = await tx.selectFrom('league.organizations').select('owner_user_id').where('id','=',id)
      .where('archived_at','is',null).where('suspended_at','is',null).forUpdate().executeTakeFirst();
    if (!org || org.owner_user_id === recipient.id) throw new ConflictException('Organization unavailable.');
    const invite = await tx.updateTable(invitations).set({accepted_by:recipient.id,accepted_at:new Date()})
      .where('organization_id','=',id).where('token_hash','=',hash).where('invited_by','=',org.owner_user_id)
      .where('email','=',recipient.email).where('accepted_at','is',null).where('revoked_at','is',null)
      .where('expires_at','>',new Date()).returning('id').executeTakeFirst();
    if (!invite) throw new ConflictException('This invitation is no longer available.');
    const membership = await tx.insertInto('league.organization_members').values({user_id:recipient.id,organization_id:id})
      .onConflict(c => c.columns(['organization_id','user_id']).doNothing()).returning('id').executeTakeFirst();
    if (!membership) throw new ConflictException('Already an administrator.');
    await logActivity(tx,id,recipient.id,'staff.accepted',membership.id);
    return { type:'staff',role:'admin',organizationId:id };
  }
}
