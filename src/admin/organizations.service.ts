import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { audit, type Admin } from './audit';
import { required } from './admin.dto';

type Change =
  | { action: 'rename'; name: string }
  | { action: 'suspend'; reason: string }
  | { action: 'reactivate' | 'archive' | 'restore' };

@Injectable()
export class OrganizationsService {
  constructor(private store: DatabaseService) {}
  change(admin: Admin, id: string, change: Change) {
    return this.store.db.transaction().execute(async (tx) => {
      const org = await tx
        .selectFrom('league.organizations')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!org) throw new NotFoundException();
      const { action } = change;
      if (
        Boolean(org.archived_at) !== (action === 'restore') ||
        (action === 'suspend' && org.suspended_at) ||
        (action === 'reactivate' && !org.suspended_at)
      )
        throw new ConflictException('The organization status has changed. Refresh and try again.');
      const now = new Date();
      if (action === 'suspend' || action === 'archive') {
        await tx.updateTable('league.venue_displays').set({ revoked_at: now }).where('revoked_at','is',null)
          .where('game_id','in',tx.selectFrom('league.games as g').innerJoin('league.seasons as s','s.id','g.season_id')
            .innerJoin('league.leagues as l','l.id','s.league_id').select('g.id').where('l.organization_id','=',id)).execute();
      }
      const update = tx.updateTable('league.organizations').where('id', '=', id).set({ updated_at: now });
      switch (change.action) {
        case 'rename': {
          const name = required(change.name);
          await update.set({ name }).execute();
          await audit(tx, 'organization_renamed', admin, { id, name }, { previousName: org.name });
          break;
        }
        case 'suspend': {
          const reason = required(change.reason);
          await update.set({ suspended_at: now, suspended_by_admin_id: admin.id, suspension_reason: reason }).execute();
          await audit(tx, 'organization_suspended', admin, org, { reason });
          break;
        }
        case 'reactivate':
          await update.set({ suspended_at: null, suspended_by_admin_id: null, suspension_reason: null }).execute();
          await audit(tx, 'organization_reactivated', admin, org);
          break;
        case 'archive': {
          await tx.updateTable('league.organization_staff_invitations').set({ revoked_at: now })
            .where('organization_id','=',id).where('accepted_at','is',null).where('revoked_at','is',null).execute();
          const cancelled = await tx
            .updateTable('league.organization_invitations')
            .set({ revoked_at: now })
            .where('organization_id', '=', id)
            .where('type', '=', 'transfer')
            .where('accepted_at', 'is', null)
            .where('revoked_at', 'is', null)
            .returning('id')
            .executeTakeFirst();
          if (cancelled)
            await audit(tx, 'invitation_revoked', admin, org, { invitationId: cancelled.id, type: 'transfer' });
          await update.set({ archived_at: now }).execute();
          await audit(tx, 'organization_archived', admin, org);
          break;
        }
        case 'restore':
          await update.set({ archived_at: null }).execute();
          await audit(tx, 'organization_restored', admin, org);
      }
      return { ok: true };
    });
  }
}
