import { ConfigService } from '@nestjs/config';
import type { DatabaseService } from '../database/database.service';
import { revalidationTags, routeResource, WebsiteRevalidationService } from './website-revalidation.service';

describe('website revalidation routing', () => {
  const id = '0b6f3f2e-4a3b-4c55-9e1f-2f6c1c7d9a10';
  it('maps league writes to the record that identifies the league', () => {
    expect(routeResource('POST', `/league/games/${id}/score`)).toEqual({ resource: 'games', id });
    expect(routeResource('PATCH', `/league/leagues/${id}/publication`)).toEqual({ resource: 'leagues', id });
    expect(routeResource('DELETE', `/league/season-teams/${id}`)).toEqual({ resource: 'season-teams', id });
    expect(routeResource('POST', `/league/seasons/${id}/consents`)).toEqual({ resource: 'seasons', id });
    expect(routeResource('DELETE', `/league/consents/${id}`)).toEqual({ resource: 'consents', id });
    expect(routeResource('POST', `/league/seasons/${id}/schedule`)).toEqual({ resource: 'seasons', id });
  });
  it('refreshes large admin archives in batches and retries a failed delivery', async () => {
    expect(routeResource('POST', `/admin/organizations/${id}/archive`)).toEqual({ resource: 'organizations', id });
    const service = new WebsiteRevalidationService(
      {} as DatabaseService,
      new ConfigService({
        WEBSITE_REVALIDATE_URL: 'https://website.example.test/api/revalidate',
        WEBSITE_REVALIDATE_SECRET: 'x'.repeat(32),
      }),
    );
    const previous = globalThis.fetch;
    const calls: string[][] = [];
    try {
      globalThis.fetch = async (_url, init) => {
        calls.push(JSON.parse(String(init?.body)).tags);
        return new Response(null, { status: calls.length === 1 ? 503 : 200 });
      };
      const tags = revalidationTags(Array.from({ length: 102 }, (_, i) => 'division-' + i));
      await service.send(tags);
      expect(calls.map((list) => list.length)).toEqual([50, 50, 50, 3]);
      expect(calls.slice(1).flat()).toEqual(tags);
    } finally {
      globalThis.fetch = previous;
    }
  });
  it('ignores reads, schedule previews and data the website never shows', () => {
    expect(routeResource('GET', `/league/games/${id}`)).toBeNull();
    expect(routeResource('POST', `/league/seasons/${id}/schedule/preview`)).toBeNull();
    for (const suffix of ['shot-clock', 'clock', 'clock/claim', 'table', 'heartbeat'])
      expect(routeResource('POST', `/league/games/${id}/live/${suffix}`)).toBeNull();
    expect(routeResource('PATCH', `/league/rosters/${id}`)).toBeNull();
    expect(routeResource('PATCH', `/league/players/${id}`)).toBeNull();
    expect(routeResource('POST', '/league/organizations')).toBeNull();
  });
  it('builds unique tags and skips the directory when no league is published', () => {
    expect(revalidationTags(['metro', 'metro', 'bay'])).toEqual(['directory', 'league:metro', 'league:bay']);
    expect(revalidationTags([])).toEqual([]);
  });
});
