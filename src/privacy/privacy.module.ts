import { Module } from '@nestjs/common';
import { AdminAuthService, AdminGuard } from '../admin/auth/admin-auth.service';
import { AuthModule } from '../auth/auth.module';
import { LeagueRateLimitGuard } from '../league/league-rate-limit.guard';
import { PublicModule } from '../public/public.module';
import { PrivacyController, PrivacyReviewController } from './privacy.controller';
import { PrivacyService } from './privacy.service';
import { PrivacyReviewService } from './privacy-review.service';

@Module({
  imports: [AuthModule, PublicModule],
  controllers: [PrivacyController, PrivacyReviewController],
  providers: [PrivacyService, PrivacyReviewService, LeagueRateLimitGuard, AdminAuthService, AdminGuard],
})
export class PrivacyModule {}
