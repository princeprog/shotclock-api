import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { EmailDto } from '../auth/auth.dto';
import { NameDto } from '../league/league.dto';
import { PublicRevalidationInterceptor } from '../public/public-revalidation.interceptor';
import type { AdminSession } from './audit';
import { Session, AdminGuard, requireRecent } from './auth/admin-auth.service';
import { DirectoryService } from './directory.service';
import { OrganizationsService } from './organizations.service';
import { OwnershipService } from './invitations/ownership.service';
import { Activity, CreateInvite, Invites, Orgs, ResendInvite, Suspend, Users } from './admin.dto';

@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(
    private directory: DirectoryService,
    private org: OrganizationsService,
    private invites: OwnershipService,
  ) {}
  @Get('dashboard') dashboard() {
    return this.directory.dashboard();
  }
  @Get('activity') activity(@Query() q: Activity) {
    return this.directory.activity(q);
  }
  @Get('users') users(@Query() q: Users) {
    return this.directory.users(q);
  }
  @Get('users/:id') user(@Param('id', ParseUUIDPipe) id: string) {
    return this.directory.user(id);
  }
  @Get('organizations') organizations(@Query() q: Orgs) {
    return this.directory.organizations(q);
  }
  @Get('organizations/:id') organization(@Param('id', ParseUUIDPipe) id: string) {
    return this.directory.organization(id);
  }
  @Get('organizations/:id/leagues') leagues(@Param('id', ParseUUIDPipe) id: string) {
    return this.directory.leagues(id);
  }
  @Get('organizations/:id/access') access(@Param('id', ParseUUIDPipe) id: string) {
    return this.directory.access(id);
  }
  @Patch('organizations/:id')
  @UseInterceptors(PublicRevalidationInterceptor)
  rename(@Session() s: AdminSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: NameDto) {
    return this.org.change(s.admin, id, { action: 'rename', name: body.name });
  }
  @Post('organizations/:id/suspend') suspend(
    @Session() s: AdminSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: Suspend,
  ) {
    requireRecent(s);
    return this.org.change(s.admin, id, { action: 'suspend', reason: body.reason });
  }
  @Post('organizations/:id/reactivate') reactivate(@Session() s: AdminSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.org.change(s.admin, id, { action: 'reactivate' });
  }
  @Post('organizations/:id/archive')
  @UseInterceptors(PublicRevalidationInterceptor)
  archive(@Session() s: AdminSession, @Param('id', ParseUUIDPipe) id: string) {
    requireRecent(s);
    return this.org.change(s.admin, id, { action: 'archive' });
  }
  @Post('organizations/:id/restore')
  @UseInterceptors(PublicRevalidationInterceptor)
  restore(@Session() s: AdminSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.org.change(s.admin, id, { action: 'restore' });
  }
  @Post('organizations/:id/transfer') transfer(
    @Session() s: AdminSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: EmailDto,
  ) {
    requireRecent(s);
    return this.invites.issue(s.admin, body.email, { organizationId: id });
  }
  @Get('invitations') invitations(@Query() q: Invites) {
    return this.directory.invitations(q);
  }
  @Post('invitations') invite(@Session() s: AdminSession, @Body() body: CreateInvite) {
    return this.invites.issue(s.admin, body.email, body);
  }
  @Post('invitations/:id/resend') resend(
    @Session() s: AdminSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ResendInvite,
  ) {
    requireRecent(s);
    return this.invites.change(s.admin, id, 'resend', body?.email);
  }
  @Post('invitations/:id/revoke') revoke(@Session() s: AdminSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.invites.change(s.admin, id, 'revoke');
  }
}
