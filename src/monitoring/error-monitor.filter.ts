import { Catch, HttpException, Logger, type ArgumentsHost } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request, Response } from 'express';
import { RateLimitFilter } from '../common/rate-limit.filter';
import { RateLimitExceeded } from '../common/rate-limit.service';
import { buildReport, describeException, routeKey } from './error-report';
import { ErrorEventsService } from './error-events.service';

const rateLimits = new RateLimitFilter();

// Handles what is left after expected 4xx responses: unexpected failures and 5xx responses get a
// reference the user can quote, a sanitized log line and an error group for Super Admin.
@Catch()
export class ErrorMonitorFilter extends BaseExceptionFilter {
  private readonly logger = new Logger('ErrorMonitor');

  constructor(private readonly events: ErrorEventsService) {
    super();
  }

  catch(exception: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http') return super.catch(exception, host);
    // Global filters run in reverse registration order, so keep the rate-limit response here too.
    if (exception instanceof RateLimitExceeded) return rateLimits.catch(exception, host);
    const status =
      exception instanceof HttpException ? exception.getStatus() : this.isHttpError(exception) ? exception.statusCode : 500;
    if (status < 500) return super.catch(exception, host);

    const http = host.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const route = typeof request.route?.path === 'string' ? (request.baseUrl ?? '') + request.route.path : routeKey(request.path);
    const { name, message, stack } = describeException(exception);
    const report = buildReport({ source: 'api', name, message, route: request.method + ' ' + route, status, stack });
    this.logger.error(`${report.reference} ${report.route} ${status} ${report.name}: ${report.message}`, report.stack ?? undefined);
    void this.events.record(report);

    if (response.headersSent) {
      response.end();
      return;
    }
    const body = exception instanceof HttpException ? exception.getResponse() : null;
    response
      .status(status)
      .setHeader('Cache-Control', 'no-store')
      .json({
        ...(body && typeof body === 'object'
          ? body
          : { statusCode: status, message: typeof body === 'string' ? body : 'Internal server error' }),
        reference: report.reference,
      });
  }
}
