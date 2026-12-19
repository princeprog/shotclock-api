import { Controller, Get, Header, Headers, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { LeagueRateLimitGuard } from './league-rate-limit.guard';
import { PlayerStatsQuery, ScheduleQuery, ScoresheetQuery, StandingsQuery } from './reports.dto';
import { ReportsService } from './reports.service';

@Controller('league')
@UseGuards(LeagueRateLimitGuard)
export class ReportsController {
  constructor(private readonly auth: AuthService, private readonly reports: ReportsService) {}

  @Get('seasons/:id/reports/schedule')
  @Header('Cache-Control', 'private, no-store')
  async schedule(@Headers('authorization') header: string, @Param('id', ParseUUIDPipe) id: string, @Query() query: ScheduleQuery) {
    return this.reports.schedule(await this.auth.leagueUserId(header), id, query);
  }

  @Get('seasons/:id/reports/standings')
  @Header('Cache-Control', 'private, no-store')
  async standings(@Headers('authorization') header: string, @Param('id', ParseUUIDPipe) id: string, @Query() query: StandingsQuery) {
    return this.reports.standings(await this.auth.leagueUserId(header), id, query);
  }

  @Get('seasons/:id/reports/player-stats')
  @Header('Cache-Control', 'private, no-store')
  async playerStats(@Headers('authorization') header: string, @Param('id', ParseUUIDPipe) id: string, @Query() query: PlayerStatsQuery) {
    return this.reports.playerStats(await this.auth.leagueUserId(header), id, query);
  }

  @Get('games/:id/reports/scoresheet')
  @Header('Cache-Control', 'private, no-store')
  async scoresheet(@Headers('authorization') header: string, @Param('id', ParseUUIDPipe) id: string, @Query() query: ScoresheetQuery) {
    return this.reports.scoresheet(await this.auth.leagueUserId(header), id, query);
  }
}
