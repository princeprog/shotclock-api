import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import type { AdminSession } from '../admin/audit';
import { AdminGuard, requireRecent, Session } from '../admin/auth/admin-auth.service';
import { AuthService } from '../auth/auth.service';
import { LeagueRateLimitGuard } from '../league/league-rate-limit.guard';
import { AcceptanceDto, PrivacyRequestDto, RequestsPage, ReviewDto, ReviewQueue } from './privacy.dto';
import { PrivacyService } from './privacy.service';
import { PrivacyReviewService } from './privacy-review.service';

@Controller('privacy')
@UseGuards(LeagueRateLimitGuard)
export class PrivacyController {
  constructor(
    private readonly auth: AuthService,
    private readonly privacy: PrivacyService,
  ) {}

  @Get('acceptance')
  @Header('Cache-Control', 'private, no-store')
  async acceptance(@Headers('authorization') header: string) {
    const { user } = await this.auth.me(header);
    return this.privacy.acceptance(user.id);
  }

  @Post('acceptance')
  @HttpCode(200)
  async accept(@Headers('authorization') header: string, @Body() input: AcceptanceDto) {
    const { user } = await this.auth.me(header);
    return this.privacy.accept(user.id, input);
  }

  @Get('requests')
  @Header('Cache-Control', 'private, no-store')
  async requests(@Headers('authorization') header: string, @Query() query: RequestsPage) {
    const { user } = await this.auth.me(header);
    return this.privacy.requests(user.id, query.page);
  }

  @Post('requests')
  async submit(@Headers('authorization') header: string, @Body() input: PrivacyRequestDto) {
    const { user } = await this.auth.me(header);
    return this.privacy.submit(user.id, input);
  }
}

@Controller('admin/privacy-requests')
@UseGuards(AdminGuard)
export class PrivacyReviewController {
  constructor(private readonly review: PrivacyReviewService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  queue(@Query() query: ReviewQueue) {
    return this.review.queue(query);
  }

  @Post(':id/review')
  @HttpCode(200)
  decide(@Session() session: AdminSession, @Param('id', ParseUUIDPipe) id: string, @Body() input: ReviewDto) {
    requireRecent(session);
    return this.review.decide(session.admin, id, input);
  }
}
