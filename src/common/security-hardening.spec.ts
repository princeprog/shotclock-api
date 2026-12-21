import { databaseSsl } from '../database/database-ssl';
import { leagueBucket } from '../league/league-rate-limit.guard';

const limits = { read: 300, write: 60, roster: 120, imports: 15, schedule: 20, live: 600, anonymous: 60 };
const env = (values: Record<string, string>) => ({ get: (key: string) => values[key] });

describe('league rate limit buckets', () => {
  it('budgets import reviews and saves together per user', () => {
    for (const path of ['/league/seasons/s/roster-imports', '/league/seasons/s/roster-imports/preview/']) {
      expect(leagueBucket('POST', path, true, limits)).toEqual(['imports', 15]);
      expect(leagueBucket('POST', path, false, limits)).toEqual(['anonymous', 60]);
    }
  });
  it('shares a separate write budget across players and roster entries', () => {
    for (const [method, path] of [
      ['POST', '/league/organizations/o/players'],
      ['POST', '/league/organizations/o/players/p/fork'],
      ['PATCH', '/league/players/p'],
      ['DELETE', '/league/organizations/o/players/p'],
      ['POST', '/league/season-teams/t/roster'],
      ['PATCH', '/league/rosters/r'],
      ['DELETE', '/league/rosters/r/'],
    ]) {
      expect(leagueBucket(method, path, true, limits)).toEqual(['roster', 120]);
      expect(leagueBucket(method, path, false, limits)).toEqual(['anonymous', 60]);
    }
    expect(leagueBucket('GET', '/league/organizations/o/players', true, limits)).toEqual(['read', 300]);
    expect(leagueBucket('HEAD', '/league/season-teams/t/roster', true, limits)).toEqual(['read', 300]);
    expect(leagueBucket('PATCH', '/league/season-teams/t', true, limits)).toEqual(['write', 60]);
    expect(leagueBucket('POST', '/league/players/p/consent', true, limits)).toEqual(['write', 60]);
  });
  it('gives schedule planning and saving the tightest budget', () => {
    for (const path of ['/league/seasons/s/schedule/preview', '/league/seasons/s/schedule/estimate', '/league/seasons/s/playoffs/suggest', '/league/seasons/s/schedule', '/league/divisions/d/playoffs', '/league/seasons/s/schedule/calendar']) {
      expect(leagueBucket('POST', path, true, limits)).toEqual(['schedule', 20]);
    }
  });
  it('separates reads, other writes and anonymous requests', () => {
    expect(leagueBucket('POST', '/league/games/g/live/events', true, limits)).toEqual(['live', 600]);
    expect(leagueBucket('GET', '/league/games/g/live', true, limits)).toEqual(['live', 600]);
    expect(leagueBucket('GET', '/league/seasons/s/schedule/status', true, limits)).toEqual(['read', 300]);
    expect(leagueBucket('PATCH', '/league/games/g', true, limits)).toEqual(['write', 60]);
    expect(leagueBucket('DELETE', '/league/teams/t', true, limits)).toEqual(['write', 60]);
    expect(leagueBucket('POST', '/league/seasons/s/schedule/preview', false, limits)).toEqual(['anonymous', 60]);
  });
  it('classifies letter-case and trailing-slash variants like the route they reach', () => {
    expect(leagueBucket('POST', '/league/Seasons/s/SCHEDULE/preview/', true, limits)).toEqual(['schedule', 20]);
    expect(leagueBucket('POST', '/League/Games/g/LIVE/events', true, limits)).toEqual(['live', 600]);
    expect(leagueBucket('POST', '/league/Season-Teams/t/Roster/', true, limits)).toEqual(['roster', 120]);
    expect(leagueBucket('GET', '/', true, limits)).toEqual(['read', 300]);
  });
});

describe('database TLS settings', () => {
  it('defaults to plain connections outside production', () => {
    expect(databaseSsl(env({}))).toBe(false);
  });
  it('requires TLS in production', () => {
    expect(() => databaseSsl(env({ NODE_ENV: 'production' }))).toThrow(/DB_SSL/);
    expect(() => databaseSsl(env({ NODE_ENV: 'production', DB_SSL: 'disable' }))).toThrow(/DB_SSL/);
    expect(() => databaseSsl(env({ DB_SSL: 'sometimes' }))).toThrow(/DB_SSL/);
  });
  it('encrypts with require and verifies certificates with verify-full', () => {
    expect(databaseSsl(env({ DB_SSL: 'require' }))).toEqual({ rejectUnauthorized: false });
    expect(databaseSsl(env({ NODE_ENV: 'production', DB_SSL: 'verify-full', DB_SSL_CA: 'line1\\nline2' }))).toEqual({ rejectUnauthorized: true, ca: 'line1\nline2' });
  });
});

