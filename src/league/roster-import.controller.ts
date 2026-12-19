import {
  Body,
  Controller,
  Header,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { PublicRevalidationInterceptor } from '../public/public-revalidation.interceptor';
import { LeagueRateLimitGuard } from './league-rate-limit.guard';
import { ImportBody, ImportCommit } from './roster-import.dto';
import { RosterImportService } from './roster-import.service';

@Controller('league/seasons/:id/roster-imports')
@UseGuards(LeagueRateLimitGuard)
export class RosterImportController {
  constructor(
    private readonly auth: AuthService,
    private readonly imports: RosterImportService,
  ) {}

  @Post('preview')
  @Header('Cache-Control', 'private, no-store')
  async preview(
    @Headers('authorization') header: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ImportBody,
  ) {
    return this.imports.preview(await this.auth.leagueUserId(header), id, body);
  }

  @Post()
  @UseInterceptors(PublicRevalidationInterceptor)
  @Header('Cache-Control', 'private, no-store')
  async commit(
    @Headers('authorization') header: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ImportCommit,
  ) {
    return this.imports.commit(await this.auth.leagueUserId(header), id, body);
  }
}
