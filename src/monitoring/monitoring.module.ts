import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AdminAuthService, AdminGuard } from '../admin/auth/admin-auth.service';
import { AuthModule } from '../auth/auth.module';
import { LeagueRateLimitGuard } from '../league/league-rate-limit.guard';
import { ErrorEventsService } from './error-events.service';
import { ErrorMonitorFilter } from './error-monitor.filter';
import { ClientErrorsController, HealthController, MonitoringAdminController } from './monitoring.controller';

@Module({
  imports: [AuthModule],
  controllers: [HealthController, ClientErrorsController, MonitoringAdminController],
  providers: [
    ErrorEventsService,
    LeagueRateLimitGuard,
    AdminAuthService,
    AdminGuard,
    { provide: APP_FILTER, useClass: ErrorMonitorFilter },
  ],
  exports: [ErrorEventsService],
})
export class MonitoringModule {}
