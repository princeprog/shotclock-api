import { Delete, Sse } from '@nestjs/common';
import { from, switchMap } from 'rxjs';
import { LiveStreamService } from '../public/live-stream.service';
import { VenueService } from '../public/venue.service';
import { ClaimDto, CommandDto, ControlDto, FinishDto, PeriodDto } from './clock.dto';
import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, UseGuards, UseInterceptors } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { PublicRevalidationInterceptor } from '../public/public-revalidation.interceptor';
import { LeagueRateLimitGuard } from './league-rate-limit.guard';
import { LiveCancelDto, LiveCorrectionDto, LiveDeviceDto, LiveEventsDto, LiveParticipationDto, LiveStartDto } from './league.dto';
import { LiveService } from './live.service';

@Controller('league/games/:id/live')
@UseGuards(LeagueRateLimitGuard)
@UseInterceptors(PublicRevalidationInterceptor)
export class LiveController {
  constructor(private readonly venue:VenueService,private readonly streams:LiveStreamService,private readonly auth: AuthService, private readonly live: LiveService) {}
  private async user(header?: string) { return this.auth.leagueUserId(header); }
  @Get() async get(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string) { return this.live.get(await this.user(h), id); }
  @Sse('stream') stream(@Headers('authorization') h:string,@Param('id',ParseUUIDPipe) id:string){
    const check=async()=>this.live.authorize(await this.user(h),id);
    return from(check()).pipe(switchMap(user=>this.streams.stream(id,'user:'+user,8,check,
      snapshot=>({version:snapshot.version}))));
  }
  @Post('displays') async createDisplay(@Headers('authorization') h:string,@Param('id',ParseUUIDPipe) id:string){
    return this.venue.create(id,await this.user(h));
  }
  @Get('displays') async displays(@Headers('authorization') h:string,@Param('id',ParseUUIDPipe) id:string){
    return this.venue.list(id,await this.user(h));
  }
  @Delete('displays/:grantId') async revoke(@Headers('authorization') h:string,@Param('id',ParseUUIDPipe) id:string,@Param('grantId',ParseUUIDPipe) grant:string){
    return this.venue.revoke(id,grant,await this.user(h));
  }
  @Post('clock/claim') async claimClock(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id:string, @Body() dto:ClaimDto) {
    return this.live.clock(await this.user(h),id,'claim',dto);
  }
  @Post('clock/release') async releaseClock(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id:string, @Body() dto:ControlDto) {
    return this.live.clock(await this.user(h),id,'release',dto);
  }
  @Post('clock/commands') async commandsClock(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id:string, @Body() dto:CommandDto) {
    return this.live.clock(await this.user(h),id,'commands',dto);
  }
  @Post('clock/heartbeat') async heartbeatClock(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id:string, @Body() dto:ControlDto) {
    return this.live.clock(await this.user(h),id,'heartbeat',dto);
  }
  @Post('start') async start(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveStartDto) { return this.live.start(await this.user(h), id, dto); }
  @Post('cancel') async cancel(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveCancelDto) { return this.live.cancel(await this.user(h), id, dto); }
  @Post('claim') async claim(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveDeviceDto) { return this.live.claim(await this.user(h), id, dto.deviceId); }
  @Post('events') async events(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveEventsDto) { return this.live.record(await this.user(h), id, dto.deviceId, dto.events); }
  @Get('events') async history(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string) { return this.live.history(await this.user(h), id); }
  // Current consoles ask who played when finishing. Kept for consoles opened before that change.
  @Post('participation') async participation(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LiveParticipationDto) { return this.live.participation(await this.user(h), id, dto); }
  @Post('events/:eventId/correct') async correct(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Param('eventId', ParseUUIDPipe) eventId: string, @Body() dto: LiveCorrectionDto) { return this.live.correct(await this.user(h), id, eventId, dto); }
  @Post('events/:eventId/void') async undo(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Param('eventId', ParseUUIDPipe) eventId: string, @Body() dto: LiveDeviceDto) { return this.live.undo(await this.user(h), id, dto.deviceId, eventId); }
  @Post('period') async period(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PeriodDto) { return this.live.nextPeriod(await this.user(h), id, dto.deviceId, dto); }
  @Post('finish') async finish(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: FinishDto) { return this.live.finish(await this.user(h), id, dto.deviceId, dto); }
  @Post('reopen') async reopen(@Headers('authorization') h: string, @Param('id', ParseUUIDPipe) id: string) { return this.live.reopen(await this.user(h), id); }
}

