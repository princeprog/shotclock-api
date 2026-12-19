import { Body, Controller, Delete, Get, Header, Headers, Param, ParseUUIDPipe, Post, UseGuards, UseInterceptors } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { PublicRevalidationInterceptor } from '../public/public-revalidation.interceptor';
import { RecordConsentDto } from './consent.dto';
import { ConsentService } from './consent.service';
import { LeagueRateLimitGuard } from './league-rate-limit.guard';

@Controller('league')
@UseGuards(LeagueRateLimitGuard)
@UseInterceptors(PublicRevalidationInterceptor)
export class ConsentController {
  constructor(private readonly auth: AuthService, private readonly consent: ConsentService) {}

  @Get('seasons/:id/consents')
  @Header('Cache-Control', 'private, no-store')
  async list(@Headers('authorization') header: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.consent.list(await this.auth.leagueUserId(header), id);
  }

  @Post('seasons/:id/consents')
  async record(@Headers('authorization') header: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RecordConsentDto) {
    return this.consent.record(await this.auth.leagueUserId(header), id, dto);
  }

  @Delete('consents/:id')
  async withdraw(@Headers('authorization') header: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.consent.withdraw(await this.auth.leagueUserId(header), id);
  }
}
