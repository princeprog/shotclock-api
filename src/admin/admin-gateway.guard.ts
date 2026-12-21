import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value: string) => createHash('sha256').update(value).digest();
const ADMIN_PREFIX = /^\/?admin(\/|$)/i;

// /admin routes answer only the Super Admin portal, which proves itself with a shared secret, so operator
// sign-in is not exposed even if the API is reachable from the internet. Required in production.
// Matching the controller's declared path covers every admin controller, whatever case the request uses.
@Injectable()
export class AdminGatewayGuard implements CanActivate {
  private readonly secret?: Buffer;
  constructor(config: ConfigService) {
    const secret = config.get<string>('ADMIN_GATEWAY_SECRET') || undefined;
    if (secret && Buffer.byteLength(secret) < 32) throw new Error('ADMIN_GATEWAY_SECRET must be at least 32 bytes');
    if (!secret && config.get<string>('NODE_ENV') === 'production') throw new Error('ADMIN_GATEWAY_SECRET is required in production');
    this.secret = secret ? digest(secret) : undefined;
  }

  canActivate(context: ExecutionContext): boolean {
    if (!this.secret || context.getType() !== 'http') return true;
    const path: unknown = Reflect.getMetadata(PATH_METADATA, context.getClass());
    if (typeof path !== 'string' || !ADMIN_PREFIX.test(path)) return true;
    const supplied = context.switchToHttp().getRequest<Request>().get('x-admin-gateway-secret') ?? '';
    if (!timingSafeEqual(this.secret, digest(supplied))) throw new ForbiddenException();
    return true;
  }
}
