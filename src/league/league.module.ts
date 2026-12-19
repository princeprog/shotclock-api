import { RosterImportController } from './roster-import.controller';
import { ReportsController } from './reports.controller';
import { RosterImportService } from './roster-import.service';
import { ReportsService } from './reports.service';
import { StaffController } from './staff.controller';
import { StaffService } from './staff.service';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LeagueController } from './league.controller';
import { LeagueService } from './league.service';
import { OrganizationSetupService } from './organization-setup.service';
import { ScorekeepersController } from './scorekeepers.controller';
import { ScorekeepersService } from './scorekeepers.service';
import { LiveController } from './live.controller';
import { LiveService } from './live.service';
import { ScheduleService } from './schedule.service';
import { LeagueRateLimitGuard } from './league-rate-limit.guard';
import { PublicModule } from '../public/public.module';

@Module({ imports: [AuthModule, PublicModule], controllers: [StaffController, RosterImportController, ReportsController, LeagueController, ScorekeepersController, LiveController], providers: [StaffService, RosterImportService, ReportsService, LeagueService, OrganizationSetupService, ScheduleService, ScorekeepersService, LiveService, LeagueRateLimitGuard], exports: [StaffService, LiveService, ScorekeepersService] })
export class LeagueModule {}
