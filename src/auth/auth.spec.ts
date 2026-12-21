import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../app.module';
import { DatabaseService } from '../database/database.service';
import { LiveStreamService } from '../public/live-stream.service';
import { AuthMailer } from './auth-mailer.service';

// Building the whole application module can exceed the 5 s default on a busy CI runner.
const BUILD_TIMEOUT = 30_000;

async function start() {
  process.env.AUTH_JWT_SECRET = 'a-test-secret-that-is-at-least-32-bytes';
  process.env.FRONTEND_URL ??= 'http://localhost:3000';
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DatabaseService)
    .useValue({})
    // Its database LISTEN connection is irrelevant here and would need DB_* settings.
    .overrideProvider(LiveStreamService)
    .useValue({})
    .overrideProvider(AuthMailer)
    .useValue({ send: async () => undefined })
    .compile();
  const app = module.createNestApplication();
  await app.init();
  return app;
}

describe('authentication HTTP contract', () => {
  it('rejects unauthenticated requests to /auth/me', async () => {
    const app = await start();
    try {
      await request(app.getHttpServer()).get('/auth/me').expect(401);
    } finally {
      await app.close();
    }
  }, BUILD_TIMEOUT);

  it('refuses /admin requests that do not come from the Super Admin portal', async () => {
    process.env.ADMIN_GATEWAY_SECRET = 'synthetic-admin-gateway-secret-of-32-bytes';
    const app = await start();
    try {
      await request(app.getHttpServer()).get('/admin/auth/me').expect(403);
      await request(app.getHttpServer()).get('/ADMIN/Auth/me/').expect(403);
      await request(app.getHttpServer()).post('/admin/auth/login').send({ email: 'operator@example.test', password: 'synthetic' }).expect(403);
      await request(app.getHttpServer()).get('/auth/me').expect(401);
    } finally {
      delete process.env.ADMIN_GATEWAY_SECRET;
      await app.close();
    }
  }, BUILD_TIMEOUT);
});
