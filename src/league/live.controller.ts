import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, UseGuards, UseInterceptors } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { PublicRevalidationInterceptor } from '../public/public-revalidation.interceptor';
import { LeagueRateLimitGuard } from './league-rate-limit.guard';
import { LiveClockDto, LiveCorrectionDto, LiveDeviceDto, LiveEventsDto, LiveParticipationDto, LiveStartDto, ShotClockCommandDto, TableModeDto } from './league.dto';
import { LiveService } from './live.service';

@Controller('league/games/:id/live')
@UseGuards(LeagueRateLimitGuard)
@UseInterceptors(PublicRevalidationInterceptor)
export class LiveController {
  constructor(private readonly auth: AuthService, private readonly live: LiveService) {}
  private async user(header?: string) { return (await this.auth.me(header)).user.id; }
  @Get() async get(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string) { return this.live.get(await this.user(h), id); }
  @Post('start') async start(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveStartDto) { return this.live.start(await this.user(h), id, dto); }
  @Post('claim') async claim(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveDeviceDto) { return this.live.claim(await this.user(h), id, dto.deviceId); }
  @Post('events') async events(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveEventsDto) { return this.live.record(await this.user(h), id, dto.deviceId, dto.events); }
  @Get('events') async history(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string) { return this.live.history(await this.user(h), id); }
  @Post('participation') async participation(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveParticipationDto) { return this.live.participation(await this.user(h), id, dto); }
  @Post('events/:eventId/correct') async correct(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Param('eventId', ParseUUIDPipe) eventId: string, @Body() dto: LiveCorrectionDto) { return this.live.correct(await this.user(h), id, eventId, dto); }
  @Post('events/:eventId/void') async undo(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Param('eventId', ParseUUIDPipe) eventId: string, @Body() dto: LiveDeviceDto) { return this.live.undo(await this.user(h), id, dto.deviceId, eventId); }
  @Post('clock') async clock(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveClockDto) { return this.live.clock(await this.user(h), id, dto); }
  @Post('clock/claim') async clockClaim(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveDeviceDto) { return this.live.clockClaim(await this.user(h), id, dto.deviceId); }
  @Post('shot-clock') async shotClock(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ShotClockCommandDto) { return this.live.shotClock(await this.user(h), id, dto); }
  @Post('table') async table(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TableModeDto) { return this.live.table(await this.user(h), id, dto.deviceId, dto.mode); }
  @Post('heartbeat') async heartbeat(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveDeviceDto) { return this.live.heartbeat(await this.user(h), id, dto.deviceId); }
  @Post('period') async period(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveDeviceDto) { return this.live.nextPeriod(await this.user(h), id, dto.deviceId); }
  @Post('finish') async finish(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveDeviceDto) { return this.live.finish(await this.user(h), id, dto.deviceId); }
  @Post('reopen') async reopen(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string) { return this.live.reopen(await this.user(h), id); }
}

