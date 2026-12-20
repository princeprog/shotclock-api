import { Module } from '@nestjs/common';
import { AdminAuthService, AdminGuard } from '../admin/auth/admin-auth.service';
import { AuthModule } from '../auth/auth.module';
import { LeagueRateLimitGuard } from '../league/league-rate-limit.guard';
import { FeedbackAdminController, FeedbackController } from './feedback.controller';
import { FeedbackService } from './feedback.service';

@Module({
  imports: [AuthModule],
  controllers: [FeedbackController, FeedbackAdminController],
  providers: [FeedbackService, LeagueRateLimitGuard, AdminAuthService, AdminGuard],
})
export class SupportModule {}
