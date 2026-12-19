import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.service';
import { ConsentService } from './consent.service';
import type { RecordConsentDto } from './consent.dto';

const databaseTests = process.env.AUTH_TEST_DB === '1' && /^shotclock_auth_dev_test_[a-f0-9]+$/.test(process.env.DB_NAME ?? '') ? describe : describe.skip;

databaseTests('publication consent against disposable PostgreSQL', () => {
  let database: DatabaseService;
  beforeAll(() => { database = new DatabaseService(new ConfigService()); });
  afterAll(async () => { await database?.onModuleDestroy(); });

  it('checks staff and roster scope, preserves history and denies restricted players', async () => {
    const db = database.db;
    const service = new ConsentService(database);
    const [owner, admin, other] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insertInto('auth.users').values([owner, admin, other].map(id => ({
      id, email: id + '@example.test', password_hash: 'unused',
    }))).execute();
    const org = await db.insertInto('league.organizations').values({ name: 'Club', owner_user_id: owner }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('league.organization_members').values({ organization_id: org.id, user_id: admin }).execute();
    const league = await db.insertInto('league.leagues').values({ name: 'Hoops', organization_id: org.id }).returning('id').executeTakeFirstOrThrow();
    const season = await db.insertInto('league.seasons').values({ league_id: league.id, name: 'Cup', slug: 'cup' }).returning('id').executeTakeFirstOrThrow();
    const division = await db.insertInto('league.divisions').values({ season_id: season.id, name: 'Open' }).returning('id').executeTakeFirstOrThrow();
    const team = await db.insertInto('league.teams').values({ league_id: league.id, name: 'Rays' }).returning('id').executeTakeFirstOrThrow();
    const st = await db.insertInto('league.season_teams').values({ team_id: team.id, division_id: division.id, season_id: season.id, league_id: league.id }).returning('id').executeTakeFirstOrThrow();
    const player = await db.insertInto('league.players').values({ first_name: 'Test', last_name: 'Player', date_of_birth: '2015-03-01' }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('league.organization_players').values({ organization_id: org.id, player_id: player.id }).execute();
    const data: RecordConsentDto = {
      playerId: player.id, approvedFields: ['stats', 'name'], authority: 'guardian',
      consentDate: '2025-01-01', expiresAt: new Date(Date.now() + 3600_000).toISOString(), evidenceReference: 'TEST-001',
    };
    await expect(service.record(owner, season.id, data)).rejects.toMatchObject({ status: 404 });
    await db.insertInto('league.rosters').values({ player_id: player.id, season_id: season.id, season_team_id: st.id }).execute();
    await expect(service.list(other, season.id)).rejects.toMatchObject({ status: 404 });
    await expect(service.record(other, season.id, data)).rejects.toMatchObject({ status: 404 });
    await expect(service.record(admin, season.id, { ...data, authority: 'adult' })).rejects.toMatchObject({ status: 400 });
    expect((await service.list(owner, season.id)).players).toMatchObject([{ consentId: null, allowDownloads: false }]);
    const grant = await service.record(admin, season.id, data);
    expect(grant.allowDownloads).toBe(false);
    const withReports = { ...data, allowDownloads: true, evidenceReference: 'TEST-002' };
    await expect(service.record(admin, season.id, withReports)).rejects.toMatchObject({ status: 409 });
    expect((await service.list(owner, season.id)).players).toMatchObject([{
      consentId: grant.id, approvedFields: data.approvedFields, authority: 'guardian', consentDate: data.consentDate, allowDownloads: false,
    }]);
    await expect(service.withdraw(other, grant.id)).rejects.toMatchObject({ status: 404 });
    await service.withdraw(owner, grant.id);
    expect(await db.selectFrom('league.publication_consents').select(['recorded_by', 'withdrawn_by'])
      .where('id', '=', grant.id).executeTakeFirst()).toEqual({ recorded_by: admin, withdrawn_by: owner });
    expect(await db.selectFrom('league.organization_activity_logs').select(['actor_id', 'action', 'record_id'])
      .where('organization_id', '=', org.id).orderBy('created_at').execute()).toEqual([
      { actor_id: admin, action: 'consent.recorded', record_id: player.id },
      { actor_id: owner, action: 'consent.withdrawn', record_id: player.id },
    ]);
    const expired = await service.record(admin, season.id, withReports);
    expect(expired.allowDownloads).toBe(true);
    expect((await service.list(owner, season.id)).players[0].allowDownloads).toBe(true);
    await db.updateTable('league.publication_consents').set({
      recorded_at: new Date(Date.now() - 90_000), expires_at: new Date(Date.now() - 30_000),
    }).where('id', '=', expired.id).execute();
    expect((await service.list(owner, season.id)).players[0].allowDownloads).toBe(false);
    const renewed = await service.record(owner, season.id, { ...withReports, evidenceReference: 'TEST-003' });
    expect((await service.list(admin, season.id)).players[0]).toMatchObject({ consentId: renewed.id, allowDownloads: true });
    await service.withdraw(owner, renewed.id);
    expect((await service.list(admin, season.id)).players[0].allowDownloads).toBe(false);
    expect(await db.selectFrom('league.publication_consents').select('allow_downloads')
      .where('id', '=', grant.id).executeTakeFirstOrThrow()).toEqual({ allow_downloads: false });
    await db.updateTable('league.organization_players').set({ processing_restricted_at: new Date() }).where('player_id', '=', player.id).execute();
    expect((await service.list(admin, season.id)).players).toEqual([]);
    await expect(service.record(owner, season.id, data)).rejects.toMatchObject({ status: 404 });
  });
});
