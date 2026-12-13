import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LeagueModule } from '../league/league.module';
import { PublicModule } from '../public/public.module';
import { InvitationsController } from '../league/invitations.controller';
import { AdminController } from './admin.controller';
import { AdminAuthController } from './auth/admin-auth.controller';
import { AdminAuthService, AdminGuard } from './auth/admin-auth.service';
import { OrganizationsService } from './organizations.service';
import { DirectoryService } from './directory.service';
import { OwnershipService } from './invitations/ownership.service';
@Module({
  imports: [AuthModule, LeagueModule, PublicModule],
  controllers: [AdminAuthController, AdminController, InvitationsController],
  providers: [AdminAuthService, AdminGuard, OrganizationsService, DirectoryService, OwnershipService],
})
export class AdminModule {}
