import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../app.module';
import { DatabaseService } from '../database/database.service';
import { LiveStreamService } from '../public/live-stream.service';
import { AuthMailer } from './auth-mailer.service';

describe('authentication HTTP contract', () => {
  it('rejects unauthenticated requests to /auth/me', async () => {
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
    try {
      await request(app.getHttpServer()).get('/auth/me').expect(401);
    } finally {
      await app.close();
    }
  // Building the whole application module can exceed the 5 s default on a busy CI runner.
  }, 30_000);
});
