import { Body, Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ChangePasswordDto, LoginDto, PasswordDto } from '../../auth/auth.dto';
import { AuthRateLimitGuard } from '../../auth/auth-rate-limit.guard';
import type { AdminSession } from '../audit';
import { AdminAuthService, AdminGuard, Session } from './admin-auth.service';

@Controller('admin/auth')
export class AdminAuthController {
  constructor(private auth: AdminAuthService) {}
  @Post('login')
  @HttpCode(200)
  @UseGuards(AuthRateLimitGuard)
  login(@Body() body: LoginDto) {
    return this.auth.login(body.email, body.password);
  }
  @Get('me')
  @UseGuards(AdminGuard)
  me(@Session() session: AdminSession) {
    return { admin: session.admin };
  }
  @Post('logout')
  @HttpCode(200)
  @UseGuards(AdminGuard)
  logout(@Session() s: AdminSession) {
    return this.auth.revoke(s, false);
  }
  @Post('sign-out-others')
  @HttpCode(200)
  @UseGuards(AdminGuard)
  others(@Session() s: AdminSession) {
    return this.auth.revoke(s, true);
  }
  @Post('change-password')
  @HttpCode(200)
  @UseGuards(AdminGuard)
  change(@Session() s: AdminSession, @Body() body: ChangePasswordDto) {
    return this.auth.confirm(s, body.currentPassword, body.newPassword);
  }
  @Post('reauthenticate')
  @HttpCode(200)
  @UseGuards(AdminGuard)
  confirm(@Session() s: AdminSession, @Body() body: PasswordDto) {
    return this.auth.confirm(s, body.password);
  }
}
