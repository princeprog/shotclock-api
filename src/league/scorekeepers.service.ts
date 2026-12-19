import { canManage } from './organization-access';
import { permissionsFor, type OfficialRole } from './official-access';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { DatabaseService } from '../database/database.service';
import type { DB } from '../database/db';
import { AuthMailer } from '../auth/auth-mailer.service';
import { RateLimitService } from '../common/rate-limit.service';
import { ensureNotArchived } from '../common/request-scope';
import { labelPending } from './bracket';
import { ensureNotSuspended, liveScoreColumns, requireActiveOrganization } from './league.service';

type Database = Kysely<DB> | Transaction<DB>;
const INVITATION_DAYS = 7;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

// Officials are invited by email to a single league.
@Injectable()
export class ScorekeepersService {
  constructor(private readonly database: DatabaseService, private readonly mailer: AuthMailer, private readonly limits: RateLimitService) {}
  private get db() { return this.database.db; }

  private async managedLeague(user: string, leagueId: string, db: Database = this.db) {
    const found = await db.selectFrom('league.leagues as l').innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
      .select(['l.id', 'l.name', 'l.archived_at', 'o.archived_at as organization_archived_at', 'o.name as organization_name', 'o.suspended_at'])
      .where('l.id', '=', leagueId).where(canManage(user, 'o.id', db.isTransaction))
      .$if(db.isTransaction, (q) => q.forShare('o')).executeTakeFirst();
    const league = requireActiveOrganization(found);
    ensureNotArchived(league.archived_at, league.organization_archived_at);
    return league;
  }

  async list(user: string, leagueId: string) {
    await this.managedLeague(user, leagueId);
    const [members, invitations] = await Promise.all([
      this.db.selectFrom('league.league_members as m').innerJoin('auth.users as u', 'u.id', 'm.user_id')
        .select(['m.id', 'm.role', 'm.user_id as userId', 'u.email', 'u.name', 'm.created_at as createdAt'])
        .where('m.league_id', '=', leagueId).orderBy('u.email').execute(),
      this.db.selectFrom('league.invitations').select(['id', 'email', 'role', 'created_at as createdAt', 'expires_at as expiresAt'])
        .where('league_id', '=', leagueId).where('accepted_at', 'is', null).where('revoked_at', 'is', null).orderBy('email').execute(),
    ]);
    return { members, invitations };
  }

  // Inviting an address that already has a pending invitation sends a fresh link and restarts its expiry.
  async invite(user: string, leagueId: string, rawEmail: string, role?: OfficialRole) {
    await this.limits.enforce(`league-invite:${user}`, 20, 60 * 60);
    const email = rawEmail.trim().toLowerCase();
    const token = randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + INVITATION_DAYS * 86_400_000);
    const { invitation, league, inviter } = await this.db.transaction().execute(async (tx) => {
      const league = await this.managedLeague(user, leagueId, tx);
      const inviter = await tx.selectFrom('auth.users').select(['email', 'name']).where('id', '=', user).executeTakeFirstOrThrow();
      if (inviter.email.toLowerCase() === email) throw new BadRequestException('You already manage this league');
      const member = await tx.selectFrom('league.league_members as m').innerJoin('auth.users as u', 'u.id', 'm.user_id').select('m.id')
        .where('m.league_id', '=', leagueId).where(sql<string>`lower(u.email)`, '=', email).executeTakeFirst();
      if (member) throw new ConflictException('This person already keeps score for this league');
      const pending = await tx.selectFrom('league.invitations').select(['id', 'role']).where('league_id', '=', leagueId).where('email', '=', email)
        .where('accepted_at', 'is', null).where('revoked_at', 'is', null).forUpdate().executeTakeFirst();
      const invitation = pending
        ? await tx.updateTable('league.invitations').set({ role: role ?? pending.role, token_hash: hash(token), expires_at: expires, invited_by_user_id: user }).where('id', '=', pending.id)
          .returning(['id', 'email', 'role', 'created_at as createdAt', 'expires_at as expiresAt']).executeTakeFirstOrThrow()
        : await tx.insertInto('league.invitations').values({ league_id: leagueId, email, role: role ?? 'scorekeeper', token_hash: hash(token), invited_by_user_id: user, expires_at: expires })
          .returning(['id', 'email', 'role', 'created_at as createdAt', 'expires_at as expiresAt']).executeTakeFirstOrThrow();
      return { invitation, league, inviter };
    });
    void this.mailer.sendInvitation(email, league.name, inviter.name?.trim() || inviter.email, token, invitation.role, league.organization_name);
    return invitation;
  }

  async revoke(user: string, invitationId: string) { return this.db.transaction().execute(async (tx) => {
    const invitation = await tx.selectFrom('league.invitations').select(['id', 'league_id', 'accepted_at', 'revoked_at']).where('id', '=', invitationId).forUpdate().executeTakeFirst();
    if (!invitation) throw new NotFoundException();
    await this.managedLeague(user, invitation.league_id, tx);
    if (invitation.accepted_at || invitation.revoked_at) throw new ConflictException('This invitation is no longer pending');
    await tx.updateTable('league.invitations').set({ revoked_at: new Date() }).where('id', '=', invitationId).execute();
    return { revoked: true };
  }); }

  removeMember(user: string, memberId: string) {
    return this.changeMember(user, memberId, null);
  }

  async changeMember(user: string, memberId: string, role: OfficialRole | null) {
    return this.db.transaction().execute(async tx => {
      const member = await tx.selectFrom('league.league_members').select(['id','league_id','user_id','role'])
        .where('id','=',memberId).forUpdate().executeTakeFirst();
      if (!member) throw new NotFoundException();
      await this.managedLeague(user, member.league_id, tx);
      if (role === member.role) return { id: memberId, role };
      if (role) {
        await tx.updateTable('league.league_members').set({ role, updated_at: new Date() }).where('id','=',memberId).execute();
      } else {
        await tx.deleteFrom('league.league_members').where('id','=',memberId).execute();
      }

      const permissions = role && permissionsFor(role);
      // Broadcast once per live game, including consoles which are only watching.
      // Release just the duties lost. Leave running timer anchors untouched.
      const releaseScore = member.user_id !== user && !permissions?.score;
      const releaseClock = member.user_id !== user && !permissions?.clock;
      await tx.updateTable('league.game_live_states')
        .where('game_id', 'in', tx.selectFrom('league.games as g')
          .innerJoin('league.seasons as s', 's.id', 'g.season_id')
          .select('g.id').where('s.league_id', '=', member.league_id).where('g.status', '=', 'live'))
        .where('finished_at', 'is', null)
        .set({
          version: sql`version + 1`, updated_at: new Date(),
          ...(releaseScore && {
            scorer_device_id: sql<string | null>`case when scorer_user_id <> ${member.user_id} then scorer_device_id end`,
            scorer_seen_at: sql<Date | null>`case when scorer_user_id <> ${member.user_id} then scorer_seen_at end`,
            scorer_user_id: sql<string | null>`nullif(scorer_user_id, ${member.user_id})`,
          }),
          ...(releaseClock && {
            clock_device_id: sql<string | null>`case when clock_user_id <> ${member.user_id} then clock_device_id end`,
            clock_seen_at: sql<Date | null>`case when clock_user_id <> ${member.user_id} then clock_seen_at end`,
            clock_user_id: sql<string | null>`nullif(clock_user_id, ${member.user_id})`,
            clock_epoch: sql<number>`case when clock_user_id = ${member.user_id} then clock_epoch + 1 else clock_epoch end`,
            clock_revision: sql<number>`case when clock_user_id = ${member.user_id} then clock_revision + 1 else clock_revision end`,
            clock_changed_at: sql<Date>`case when clock_user_id = ${member.user_id} then now() else clock_changed_at end`,
          }),
        })
        .returning(sql`pg_notify('game_live', game_id::text)`.as('notified')).execute();
      return role ? { id: memberId, role } : { removed: true };
    });
  }

  private invitationByToken(token: string, db: Database = this.db) {
    return db.selectFrom('league.invitations as i').innerJoin('league.leagues as l', 'l.id', 'i.league_id').innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
      .select(['i.id', 'i.role', 'i.league_id', 'i.email', 'i.expires_at', 'i.accepted_at', 'i.revoked_at', 'l.name as league_name', 'o.name as organization_name', 'l.archived_at', 'o.archived_at as organization_archived_at', 'o.suspended_at'])
      .where('i.token_hash', '=', hash(token));
  }
  private status(invitation: { expires_at: Date; accepted_at: Date | null; revoked_at: Date | null; archived_at: Date | null; organization_archived_at: Date | null; suspended_at: Date | null }) {
    if (invitation.accepted_at) return 'accepted' as const;
    if (invitation.revoked_at || invitation.archived_at || invitation.organization_archived_at) return 'revoked' as const;
    if (new Date(invitation.expires_at).getTime() <= Date.now()) return 'expired' as const;
    if (invitation.suspended_at) return 'suspended' as const;
    return 'pending' as const;
  }

  // Shown before sign-in so the invitee knows which league the link is for.
  async lookup(token: string) {
    const invitation = await this.invitationByToken(token)
      .select(({ exists, selectFrom }) => exists(selectFrom('auth.users as u').select('u.id')
        .whereRef('u.email', '=', 'i.email')).as('accountExists'))
      .executeTakeFirst();
    if (!invitation) throw new NotFoundException();
    return {
      type: 'scorekeeper' as const, role: invitation.role, accountExists: Boolean(invitation.accountExists), status: this.status(invitation),
      leagueName: invitation.league_name, organizationName: invitation.organization_name, email: invitation.email,
    };
  }

  async accept(user: { id: string; email: string; emailVerified: boolean }, token: string, transaction?: Transaction<DB>) {
    const accept = async (tx: Transaction<DB>) => {
      const invitation = await this.invitationByToken(token, tx).forUpdate('i').forShare(['l', 'o']).executeTakeFirst();
      if (!invitation) throw new NotFoundException();
      const matches = user.email.toLowerCase() === invitation.email;
      if (invitation.suspended_at && !matches) throw new NotFoundException();
      ensureNotSuspended(invitation.suspended_at);
      const status = this.status(invitation);
      if (status === 'accepted') throw new ConflictException('This invitation was already accepted');
      if (status === 'revoked') throw new ConflictException('This invitation was cancelled. Ask the league owner for a new one.');
      if (status === 'expired') throw new ConflictException('This invitation has expired. Ask the league owner for a new one.');
      if (!matches) throw new ConflictException(`This invitation was sent to ${invitation.email}. Sign in with that email to accept it.`);
      if (!user.emailVerified) throw new ConflictException('Verify your email before accepting the invitation');
      await tx.insertInto('league.league_members').values({ league_id: invitation.league_id, user_id: user.id, role: invitation.role })
        .onConflict((conflict) => conflict.columns(['league_id', 'user_id']).doNothing()).execute();
      await tx.updateTable('league.invitations').set({ accepted_at: new Date(), accepted_by_user_id: user.id }).where('id', '=', invitation.id).execute();
      return { role: invitation.role, leagueId: invitation.league_id, leagueName: invitation.league_name };
    };
    return transaction ? accept(transaction) : this.db.transaction().execute(accept);
  }

  // Leagues the user owns or keeps score for, with their live games and the next upcoming scheduled games from today on.
  async scorekeeping(user: string) {
    const owned = this.db.selectFrom('league.leagues as l').innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
      .select(['l.id', 'l.name', 'l.time_zone', 'o.name as organization_name', 'o.id as organization_id', 'o.suspended_at', sql<string>`case when o.owner_user_id = ${user} then 'owner' else 'admin' end`.as('role')])
      .where(canManage(user, 'o.id', false)).where('l.archived_at', 'is', null).where('o.archived_at', 'is', null);
    const scored = this.db.selectFrom('league.league_members as m').innerJoin('league.leagues as l', 'l.id', 'm.league_id').innerJoin('league.organizations as o', 'o.id', 'l.organization_id')
      .select(['l.id', 'l.name', 'l.time_zone', 'o.name as organization_name', 'o.id as organization_id', 'o.suspended_at', 'm.role'])
      .where('m.user_id', '=', user).where(sql<boolean>`not ${canManage(user, 'o.id', false)}`).where('l.archived_at', 'is', null).where('o.archived_at', 'is', null);
    const accessible = await owned.union(scored).orderBy('name').execute();
    const suspended = new Set<string>();
    const leagues = accessible.flatMap(({ organization_id, suspended_at, ...league }) => {
      if (!suspended_at) return [league];
      suspended.add(organization_id);
      return [];
    });
    const roles = new Map(leagues.map(l => [l.id, l.role]));
    const suspendedCount = suspended.size;
    if (!leagues.length) return { leagues, games: [], suspendedCount };
    const zone = sql<string>`coalesce(l.time_zone, 'UTC')`;
    const todayStart = sql<Date>`(date_trunc('day', now() AT TIME ZONE ${zone}) AT TIME ZONE ${zone})`;
    const rows = await this.db.selectFrom('league.games as g').innerJoin('league.seasons as s', 's.id', 'g.season_id').innerJoin('league.leagues as l', 'l.id', 's.league_id')
      .innerJoin('league.divisions as d', 'd.id', 'g.division_id')
      .leftJoin('league.season_teams as h', 'h.id', 'g.home_season_team_id').leftJoin('league.teams as ht', 'ht.id', 'h.team_id')
      .leftJoin('league.season_teams as a', 'a.id', 'g.away_season_team_id').leftJoin('league.teams as at', 'at.id', 'a.team_id')
      .leftJoin('league.venues as v', 'v.id', 'g.venue_id')
      .leftJoin('league.game_live_states as ls', 'ls.game_id', 'g.id')
      .selectAll('g').select(['ht.name as home_name', 'at.name as away_name', 'v.name as venue_name', 'd.name as division_name', 's.name as season_name', 'l.name as league_name', 'l.time_zone'])
      .select(liveScoreColumns).select(['l.id as league_id','ls.period', 'ls.period_count', 'ls.timing_mode', 'ls.clock_user_id', 'ls.clock_seen_at','l.published_at'])
      .where('l.id', 'in', leagues.map((league) => league.id)).where('s.status', '=', 'active').where('s.archived_at', 'is', null)
      .where((eb) => eb.or([
        eb('g.status', '=', 'live'),
        eb.and([eb('g.status', '=', 'scheduled'), eb('g.scheduled_at', '>=', todayStart)]),
      ]))
      .orderBy(sql`g.status = 'live'`, 'desc').orderBy('g.scheduled_at').orderBy('g.id').limit(50).execute();
    const games = await labelPending(this.db, rows);
    return { leagues: leagues.filter(l => roles.get(l.id) === l.role).map(l => ({ ...l, permissions: permissionsFor(l.role) })),
      suspendedCount, games: games.map(({clock_user_id,clock_seen_at,published_at,...row})=>{
      const role = roles.get(row.league_id)!;
      const permissions = permissionsFor(role);
      return { ...row, role, permissions, published:!!published_at, displayEnabled:permissions.displays && process.env.ENABLE_GAME_TIMING==='true',
      clockStatus:!clock_user_id ? 'Unclaimed' : clock_seen_at && Date.now()-clock_seen_at.getTime()<15000 ? 'Connected' : 'Offline'
    }; }) };
  }
}

