import { Body, Controller, Delete, Get, Headers, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { IsEmail, IsInt, IsOptional, Max, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { AuthService } from '../auth/auth.service';
import { LeagueRateLimitGuard } from './league-rate-limit.guard';
import { StaffService } from './staff.service';

class InviteStaff {
  @IsEmail() @MaxLength(254) email!: string;
}
class ActivityQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
}

@Controller('league/organizations/:id')
@UseGuards(LeagueRateLimitGuard)
export class StaffController {
  constructor(private auth: AuthService, private staff: StaffService) {}
  private async user(header: string) { return (await this.auth.me(header)).user.id; }

  @Get('staff')
  async list(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.staff.list(id, await this.user(h));
  }

  @Post('staff/invitations')
  async invite(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() input: InviteStaff) {
    return this.staff.issue(id, await this.user(h), input);
  }

  @Post('staff/invitations/:invitation/resend')
  async resend(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string,
    @Param('invitation', ParseUUIDPipe) inviteId: string) {
    return this.staff.issue(id, await this.user(h), { inviteId });
  }

  @Delete('staff/invitations/:invitation')
  async revoke(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string,
    @Param('invitation', ParseUUIDPipe) invitation: string) {
    return this.staff.revoke(id, await this.user(h), invitation);
  }

  @Delete('staff/:member')
  async remove(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string,
    @Param('member', ParseUUIDPipe) member: string) {
    return this.staff.remove(id, await this.user(h), member);
  }

  @Get('activity')
  async activity(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Query() query: ActivityQuery) {
    return this.staff.activity(id, await this.user(h), query.page, query.pageSize);
  }
}
