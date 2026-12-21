import { Controller, ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminGatewayGuard } from './admin-gateway.guard';

@Controller('admin/feedback') class AdminFeedback {}
@Controller('Admin') class AdminRoot {}
@Controller('administrators') class NotAdmin {}
@Controller('league') class League {}

const secret = 'synthetic-admin-gateway-secret-of-32-bytes';
// ConfigService falls back to process.env for missing keys, so each case states the secret explicitly.
const guardWith = (settings: Record<string, string>) => new AdminGatewayGuard(new ConfigService({ ADMIN_GATEWAY_SECRET: '', ...settings }));
const context = (target: object, header?: string) => ({
  getType: () => 'http',
  getClass: () => target,
  switchToHttp: () => ({ getRequest: () => ({ get: (name: string) => (name === 'x-admin-gateway-secret' ? header : undefined) }) }),
}) as unknown as ExecutionContext;

describe('admin gateway guard', () => {
  const guard = guardWith({ ADMIN_GATEWAY_SECRET: secret });
  it('admits /admin requests only with the portal secret', () => {
    expect(guard.canActivate(context(AdminFeedback, secret))).toBe(true);
    expect(() => guard.canActivate(context(AdminFeedback))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(context(AdminRoot, `${secret}x`))).toThrow(ForbiddenException);
  });
  it('leaves other controllers alone', () => {
    expect(guard.canActivate(context(League))).toBe(true);
    expect(guard.canActivate(context(NotAdmin))).toBe(true);
  });
  it('is required in production, must be long enough and is optional elsewhere', () => {
    expect(() => guardWith({ NODE_ENV: 'production' })).toThrow(/required in production/);
    expect(() => guardWith({ ADMIN_GATEWAY_SECRET: 'short' })).toThrow(/32 bytes/);
    expect(guardWith({ NODE_ENV: 'development' }).canActivate(context(AdminFeedback))).toBe(true);
  });
});
