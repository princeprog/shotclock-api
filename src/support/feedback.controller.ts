import { Body, Controller, Get, Header, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import type { AdminSession } from '../admin/audit';
import { AdminGuard, Session } from '../admin/auth/admin-auth.service';
import { AuthService } from '../auth/auth.service';
import { LeagueRateLimitGuard } from '../league/league-rate-limit.guard';
import { CommentDto, FeedbackDto, FeedbackPage, FeedbackQueue, FeedbackUpdateDto } from './feedback.dto';
import { FeedbackService } from './feedback.service';

// Any signed-in account can send feedback, including league officials without organization access.
@Controller('support/feedback')
@UseGuards(LeagueRateLimitGuard)
export class FeedbackController {
  constructor(
    private readonly auth: AuthService,
    private readonly feedback: FeedbackService,
  ) {}

  @Post()
  async submit(@Headers('authorization') header: string, @Body() input: FeedbackDto) {
    const { user } = await this.auth.me(header);
    return this.feedback.submit(user, input);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async mine(@Headers('authorization') header: string, @Query() query: FeedbackPage) {
    const { user } = await this.auth.me(header);
    return this.feedback.mine(user.id, query.page);
  }

  @Post(':id/comments')
  async comment(@Headers('authorization') header: string, @Param('id', ParseUUIDPipe) id: string, @Body() input: CommentDto) {
    const { user } = await this.auth.me(header);
    return this.feedback.comment(user, id, input);
  }
}

@Controller('admin/feedback')
@UseGuards(AdminGuard)
export class FeedbackAdminController {
  constructor(private readonly feedback: FeedbackService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  queue(@Query() query: FeedbackQueue) {
    return this.feedback.queue(query);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.feedback.detail(id);
  }

  @Post(':id/update')
  @HttpCode(200)
  update(@Session() session: AdminSession, @Param('id', ParseUUIDPipe) id: string, @Body() input: FeedbackUpdateDto) {
    return this.feedback.update(session.admin, id, input);
  }
}
