import { Body, Controller, Post, Headers, UseGuards } from '@nestjs/common';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { AuthRateLimitGuard } from '../auth/auth-rate-limit.guard';
import { AuthService } from '../auth/auth.service';
import { OwnershipService } from '../admin/invitations/ownership.service';
import { InvitationTokenDto } from './league.dto';
class Registration extends InvitationTokenDto {
  @IsString() @MinLength(12) @MaxLength(128) password: string;
  @IsString() @MinLength(1) @MaxLength(120) name: string;
}
@Controller('invitations')
@UseGuards(AuthRateLimitGuard)
export class InvitationsController {
  constructor(
    private invitations: OwnershipService,
    private auth: AuthService,
  ) {}
  @Post('lookup') lookup(@Body() dto: InvitationTokenDto) {
    return this.invitations.lookup(dto.token);
  }
  @Post('register') register(@Body() dto: Registration) {
    return this.invitations.accept(dto.token, dto);
  }
  @Post('accept') async accept(@Headers('authorization') header: string | undefined, @Body() dto: InvitationTokenDto) {
    return this.invitations.accept(dto.token, (await this.auth.me(header)).user);
  }
}
