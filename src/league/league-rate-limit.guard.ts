import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { AuthService } from '../auth/auth.service';
import { RateLimitService } from '../common/rate-limit.service';
import { clientIp, trustedGateway, type TrustedGateway } from '../common/client-ip';

export type LeagueLimits = { read: number; write: number; roster: number; imports: number; schedule: number; live: number; anonymous: number };
const WINDOW_SECONDS = 60;
// Schedule planning and saving can do heavy work, so they get the tightest budget.
const SCHEDULE_ROUTE = /\/(schedule|playoffs)(\/(preview|estimate|suggest|validate|calendar))?$/;
// Live scoring records a play every few seconds, so it has its own, larger budget.
const LIVE_ROUTE = /^\/league\/games\/[^/]+\/live(\/|$)/;
// Entering one player may require both creating a player and registering them on a team.
const ROSTER_ROUTE = /^\/league\/(?:organizations\/[^/]+\/players(?:\/[^/]+(?:\/fork)?)?|players\/[^/]+|season-teams\/[^/]+\/roster|rosters\/[^/]+)\/?$/i;

export function leagueBucket(method: string, requestPath: string, authenticated: boolean, limits: LeagueLimits): [string, number] {
  // Routing ignores letter case and a trailing slash, so variants must land in the same bucket.
  const path = requestPath.toLowerCase().replace(/(.)\/+$/, '$1');
  if (!authenticated) return ['anonymous', limits.anonymous];
  if (LIVE_ROUTE.test(path)) return ['live', limits.live];
  if (method !== 'GET' && SCHEDULE_ROUTE.test(path)) return ['schedule', limits.schedule];
  if (method === 'GET' || method === 'HEAD') return ['read', limits.read];
  if (/^\/league\/seasons\/[^/]+\/roster-imports(\/preview)?\/?$/i.test(path)) return ['imports', limits.imports];
  if (ROSTER_ROUTE.test(path)) return ['roster', limits.roster];
  return ['write', limits.write];
}

function positive(config: ConfigService, key: string, fallback: number) {
  const value = Number(config.get<string>(key) ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}

// Per-user limits for league requests. Only the token signature is checked here; the handler still validates the session.
@Injectable()
export class LeagueRateLimitGuard implements CanActivate {
  private readonly gateway: TrustedGateway;
  private readonly limits: LeagueLimits;
  constructor(private readonly counters: RateLimitService, private readonly auth: AuthService, config: ConfigService) {
    this.gateway = trustedGateway(config);
    this.limits = {
      read: positive(config, 'LEAGUE_RATE_LIMIT_READ', 300),
      write: positive(config, 'LEAGUE_RATE_LIMIT_WRITE', 60),
      imports: positive(config, 'LEAGUE_RATE_LIMIT_IMPORTS', 15),
      roster: positive(config, 'LEAGUE_RATE_LIMIT_ROSTER', 120),
      schedule: positive(config, 'LEAGUE_RATE_LIMIT_SCHEDULE', 20),
      live: positive(config, 'LEAGUE_RATE_LIMIT_LIVE', 600),
      anonymous: positive(config, 'LEAGUE_RATE_LIMIT_ANONYMOUS', 60),
    };
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const user = await this.auth.accessTokenUser(req.get('authorization'));
    const [bucket, limit] = leagueBucket(req.method, req.path, !!user, this.limits);
    await this.counters.enforce(`league:${bucket}:${user ? `user:${user}` : `ip:${clientIp(req, this.gateway)}`}`, limit, WINDOW_SECONDS);
    return true;
  }
}

