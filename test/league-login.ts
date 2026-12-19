import request from 'supertest';
import { versions } from '../src/privacy/privacy.dto';

// Exercise both HTTP gates in the fixture, including the current notice version.
export async function loginForLeague(server: Parameters<typeof request>[0], credentials: { email: string; password: string }): Promise<request.Response> {
  const response = await request(server).post('/auth/login').send(credentials).expect(200);
  await request(server).post('/privacy/acceptance')
    .set('Authorization', 'Bearer ' + response.body.accessToken)
    .send({ ...versions, acceptTerms: true, acknowledgeNotice: true }).expect(200);
  return response;
}
