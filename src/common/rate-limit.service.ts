import { HttpException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { DatabaseService } from '../database/database.service';

export class RateLimitExceeded extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super({ statusCode: 429, message: 'Too many requests', retryAfterSeconds }, 429);
  }
}

// Fixed-window counters in PostgreSQL, shared by every API instance. Keys are hashed so they never store emails or IPs.
@Injectable()
export class RateLimitService {
  constructor(private readonly database: DatabaseService) {}

  async enforce(key: string, limit: number, windowSeconds: number): Promise<void> {
    const digest = createHash('sha256').update(key).digest('hex');
    // Use the same row and database clock as the counter. A denied request never extends its window.
    const result = await sql<{ count: number; retry_after: number }>`
      INSERT INTO auth.rate_limits AS current_limit (key, window_start, count) VALUES (${digest}, now(), 1)
      ON CONFLICT (key) DO UPDATE SET
        count = CASE WHEN current_limit.window_start <= now() - make_interval(secs => ${windowSeconds})
          THEN 1 ELSE current_limit.count + 1 END,
        window_start = CASE WHEN current_limit.window_start <= now() - make_interval(secs => ${windowSeconds})
          THEN now() ELSE current_limit.window_start END
      RETURNING count, greatest(1, ceil(extract(epoch FROM
        window_start + make_interval(secs => ${windowSeconds}) - clock_timestamp()
      )))::integer AS retry_after
    `.execute(this.database.db);
    const counter = result.rows[0];
    if (counter.count > limit) throw new RateLimitExceeded(counter.retry_after);
  }
}

