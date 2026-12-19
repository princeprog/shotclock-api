import { BadRequestException, ValidationPipe, type Type } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PlayerStatsQuery, ScheduleQuery, ScoresheetQuery, StandingsQuery } from './reports.dto';

const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
const parse = (metatype: Type, query: object) => pipe.transform(query, { type: 'query', metatype });

describe('report filters', () => {
  it.each([ScheduleQuery, StandingsQuery, PlayerStatsQuery, ScoresheetQuery])('requires a single explicit audience on %p', async query => {
    for (const audience of [undefined, 'public', ['internal', 'shareable']]) {
      await expect(parse(query, { audience, format: 'print' })).rejects.toThrow(BadRequestException);
    }
    await expect(parse(query, { audience: 'shareable', format: 'print' })).resolves.toMatchObject({ audience: 'shareable' });
  });

  it('distinguishes previews from printing and rejects unsupported export formats', async () => {
    await expect(parse(ScoresheetQuery, { audience: 'internal' })).resolves.toMatchObject({ audience: 'internal' });
    await expect(parse(ScoresheetQuery, { audience: 'internal', format: 'csv' })).rejects.toThrow(BadRequestException);
    await expect(parse(StandingsQuery, { audience: 'internal', format: 'pdf' })).rejects.toThrow(BadRequestException);
    await expect(parse(StandingsQuery, { audience: 'internal' })).resolves.toMatchObject({ audience: 'internal' });
  });

  it('validates scoped team and division filters', async () => {
    const query = { audience: 'internal', search: 'River', teamId: randomUUID(), divisionId: randomUUID() };
    await expect(parse(PlayerStatsQuery, query)).resolves.toMatchObject(query);
    await expect(parse(PlayerStatsQuery, { ...query, teamId: 'bad' })).rejects.toThrow(BadRequestException);
    await expect(parse(StandingsQuery, query)).rejects.toThrow(BadRequestException);
  });

  it('only accepts schedule dates with an explicit time zone and supported statuses', async () => {
    const valid = { audience: 'internal', from: '2026-01-01T00:00:00+08:00', to: '2026-01-02T00:00:00Z', status: 'scheduled' };
    await expect(parse(ScheduleQuery, valid)).resolves.toMatchObject(valid);
    for (const change of [{ from: '2026-01-01' }, { to: '2026-02-31T00:00:00Z' }, { status: 'live' }]) {
      await expect(parse(ScheduleQuery, { ...valid, ...change })).rejects.toThrow(BadRequestException);
    }
  });
});
