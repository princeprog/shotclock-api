import { BadRequestException, Controller, Get, type INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { RateLimitExceeded } from '../common/rate-limit.service';
import { buildReport, redact, referencePrefix, routeKey, type ErrorReport } from './error-report';
import { ErrorEventsService } from './error-events.service';
import { ErrorMonitorFilter } from './error-monitor.filter';

const id = '5b0b5a6e-3c1d-4e8f-9a2b-7c6d5e4f3a21';

describe('error reports', () => {
  it('removes contact details and credentials but keeps record identifiers', () => {
    const token = 'a'.repeat(43);
    const text = redact(`Owner jane.doe+league@example.com called 09171234567 with ${token} for ${id}`, 500);
    expect(text).toBe(`Owner [email] called [number] with [redacted] for ${id}`);
    expect(redact('x'.repeat(30) + '\u0007', 10)).toBe('xxxxxxxxx…');
  });

  it('groups failures that differ only by record, number or quoted input', () => {
    const one = buildReport({ source: 'api', name: 'TypeError', message: `Game ${id} failed after 120 ms: "abc"`, route: 'GET /league/games/:id' });
    const two = buildReport({ source: 'api', name: 'TypeError', message: 'Game 0f0e0d0c-0b0a-4908-8706-050403020100 failed after 7 ms: "xyz"', route: 'GET /league/games/:id' });
    expect(two.fingerprint).toBe(one.fingerprint);
    expect(one.reference).toMatch(/^ERR-[0-9A-F]{8}$/);
    expect(referencePrefix(one.reference.toLowerCase())).toBe(one.fingerprint.slice(0, 8));
    expect(buildReport({ ...one, source: 'organizer' }).fingerprint).not.toBe(one.fingerprint);
    expect(buildReport({ ...one, route: 'GET /league/seasons/:id' }).fingerprint).not.toBe(one.fingerprint);
  });

  it('keeps routes and names readable and bounded', () => {
    expect(routeKey(`/scorekeeping/games/${id}/clock?tab=1#x`)).toBe('/scorekeeping/games/:id/clock');
    expect(routeKey('/manage/rosters/42')).toBe('/manage/rosters/:n');
    const report = buildReport({ source: 'organizer', name: '<script>', message: '   ', route: '/' });
    expect(report).toMatchObject({ name: 'Error', message: '(no message)', status: null, stack: null });
    expect(referencePrefix('ERR-12345')).toBeNull();
  });
});

@Controller('probe')
class ProbeController {
  @Get('broken/:id') broken() {
    throw new Error('Lookup failed for owner@example.com');
  }
  @Get('invalid') invalid() {
    throw new BadRequestException('Choose a season.');
  }
  @Get('limited') limited() {
    throw new RateLimitExceeded(7);
  }
}

describe('error monitor filter', () => {
  let app: INestApplication;
  const recorded: ErrorReport[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ProbeController],
      providers: [
        { provide: ErrorEventsService, useValue: { record: async (report: ErrorReport) => void recorded.push(report) } },
        { provide: APP_FILTER, useClass: ErrorMonitorFilter },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.init();
  });
  afterAll(() => app?.close());
  beforeEach(() => (recorded.length = 0));

  it('answers unexpected failures with a reference and records a sanitized group', async () => {
    const response = await request(app.getHttpServer()).get('/probe/broken/' + id).expect(500);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ statusCode: 500, message: 'Internal server error', reference: recorded[0].reference });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ source: 'api', route: 'GET /probe/broken/:id', status: 500, name: 'Error', message: 'Lookup failed for [email]' });
    expect(recorded[0].stack).not.toContain('owner@example.com');
  });

  it('leaves expected client errors and rate limits unchanged', async () => {
    const invalid = await request(app.getHttpServer()).get('/probe/invalid').expect(400);
    expect(invalid.body).toEqual({ statusCode: 400, message: 'Choose a season.', error: 'Bad Request' });
    const limited = await request(app.getHttpServer()).get('/probe/limited').expect(429);
    expect(limited.headers['retry-after']).toBe('7');
    expect(limited.body.retryAfterSeconds).toBe(7);
    expect(recorded).toEqual([]);
  });
});
