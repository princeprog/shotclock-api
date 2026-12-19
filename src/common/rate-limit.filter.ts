import { Catch, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { RateLimitExceeded } from './rate-limit.service';

// Applies to both guard-level limits and checks inside services, such as password verification.
@Catch(RateLimitExceeded)
export class RateLimitFilter implements ExceptionFilter<RateLimitExceeded> {
  catch(error: RateLimitExceeded, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    response.setHeader('Retry-After', error.retryAfterSeconds);
    response.setHeader('Cache-Control', 'no-store');
    response.status(error.getStatus()).json(error.getResponse());
  }
}
