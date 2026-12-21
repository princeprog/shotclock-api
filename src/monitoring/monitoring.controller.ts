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
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import type { AdminSession } from '../admin/audit';
import { AdminGuard, Session } from '../admin/auth/admin-auth.service';
import { AuthService } from '../auth/auth.service';
import { RateLimitService } from '../common/rate-limit.service';
import { LeagueRateLimitGuard } from '../league/league-rate-limit.guard';
import { buildReport, routeKey } from './error-report';
import { ErrorEventsService } from './error-events.service';
import { ClientErrorDto, ErrorQuery } from './monitoring.dto';

// Unauthenticated probes for uptime monitors and load balancers. They reveal no version or configuration.
@Controller('health')
export class HealthController {
  constructor(private readonly events: ErrorEventsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @Header('Cache-Control', 'no-store')
  async ready(@Res({ passthrough: true }) response: Response) {
    if (await this.events.databaseReady()) return { status: 'ok', database: 'ok' };
    response.status(503);
    return { status: 'unavailable', database: 'unavailable' };
  }
}

@Controller('support/errors')
@UseGuards(LeagueRateLimitGuard)
export class ClientErrorsController {
  constructor(
    private readonly auth: AuthService,
    private readonly events: ErrorEventsService,
    private readonly limits: RateLimitService,
  ) {}

  @Post()
  async report(@Headers('authorization') header: string, @Body() input: ClientErrorDto) {
    const { user } = await this.auth.me(header);
    await this.limits.enforce('client-errors:' + user.id, 30, 3600);
    const report = buildReport({
      source: 'organizer',
      name: input.name,
      message: input.message,
      route: routeKey(input.page),
      stack: input.stack,
    });
    await this.events.record(report);
    return { reference: report.reference };
  }
}

@Controller('admin')
@UseGuards(AdminGuard)
export class MonitoringAdminController {
  constructor(private readonly events: ErrorEventsService) {}

  @Get('errors')
  @Header('Cache-Control', 'private, no-store')
  errors(@Query() query: ErrorQuery) {
    return this.events.list(query);
  }

  @Post('errors/:id/resolve')
  @HttpCode(200)
  resolve(@Session() session: AdminSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.events.resolve(session.admin, id);
  }

  @Get('system')
  @Header('Cache-Control', 'private, no-store')
  system() {
    return this.events.system();
  }
}
