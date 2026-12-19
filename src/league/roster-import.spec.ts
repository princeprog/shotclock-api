import { ValidationPipe } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ImportBody, ImportCommit, type ImportRow } from './roster-import.dto';
import { prepareImport, type ImportContext } from './roster-import';

const team = { id: randomUUID(), name: 'River Hawks', division: 'U18', minAge: 15, maxAge: 18 };
const second = { ...team, id: randomUUID(), division: 'Open', minAge: null, maxAge: null };
const row: ImportRow = {
  row: 2,
  team: '  River   HAWKS ',
  division: 'u18',
  firstName: ' Jo ',
  lastName: 'Smith',
  dateOfBirth: '2010-07-01',
  jerseyNumber: '00',
  position: 'PG',
};
const player = {
  id: randomUUID(),
  firstName: 'JO',
  lastName: ' Smith',
  dateOfBirth: row.dateOfBirth,
  restricted: false,
};
const context: ImportContext = { start: '2025-07-01', teams: [team, second], players: [], registrations: [] };

function review(change: Partial<ImportRow> = {}, state: Partial<ImportContext> = {}) {
  return prepareImport({ rows: [{ ...row, ...change }] }, { ...context, ...state }).rows[0];
}

describe('roster import review', () => {
  it('resolves a division registration, normalizes optional values and keeps sheet row numbers', () => {
    const result = prepareImport({ rows: [row] }, context);
    expect(result.rows[0]).toEqual({
      row: 2,
      action: 'create',
      seasonTeamId: team.id,
      matches: [],
      errors: [],
    });
    expect(result.entries[0]).toMatchObject({
      firstName: 'Jo',
      lastName: 'Smith',
      position: 'point_guard',
      jerseyNumber: 0,
    });
    expect(result.teams[0]).toEqual({ id: team.id, name: team.name, division: team.division });
    expect(
      prepareImport({ rows: [{ ...row, position: '', jerseyNumber: '' }] }, context).entries[0],
    ).toMatchObject({ position: null, jerseyNumber: null });
  });
  it.each([
    ['SG', 'shooting_guard'],
    ['small Forward', 'small_forward'],
    ['power_forward', 'power_forward'],
    ['C', 'center'],
  ])('normalizes %s', (position, expected) => {
    expect(prepareImport({ rows: [{ ...row, position }] }, context).entries[0].position).toBe(expected);
  });
  it('requires an unambiguous team and locks a single-team file to its registration', () => {
    expect(review({ division: '' }).action).toBe('error');
    expect(review({ team: 'Missing', seasonTeamId: second.id }).seasonTeamId).toBe(second.id);
    expect(review({ seasonTeamId: randomUUID() }).action).toBe('error');
    expect(review({}, { teams: [team, { ...team, id: randomUUID() }] }).action).toBe('error');
    const single = { ...row, team: '', division: '' };
    const { rows } = prepareImport(
      {
        seasonTeamId: team.id,
        rows: [single, { ...single, row: 8, firstName: 'Alex', seasonTeamId: second.id, jerseyNumber: '' }],
      },
      context,
    );
    expect(rows.map((r) => r.action)).toEqual(['create', 'error']);
  });
  it.each([
    { firstName: ' ' },
    { lastName: 'x'.repeat(81) },
    { firstName: '\u0000' },
    { dateOfBirth: '2007-07-01' },
    { dateOfBirth: '2010-07-02' },
    { dateOfBirth: '2009-02-29' },
    { dateOfBirth: '0000-01-01' },
    { dateOfBirth: '3000-01-01' },
    { dateOfBirth: '' },
    { jerseyNumber: '1000' },
    { jerseyNumber: '1e2' },
    { jerseyNumber: '-1' },
    { position: 'wing' },
  ])('blocks invalid or ineligible fields %j', (change) => {
    expect(review(change).action).toBe('error');
  });
  it('detects duplicate people across teams and duplicate numbers within a team', () => {
    const result = prepareImport(
      {
        rows: [
          row,
          { ...row, row: 5, firstName: 'jo', division: 'Open' },
          { ...row, row: 8, lastName: 'Lane', jerseyNumber: '0' },
          { ...row, row: 12, lastName: 'Hill', division: 'Open', jerseyNumber: '1' },
        ],
      },
      context,
    );
    expect(result.rows[1].errors.join()).toMatch(/row 2/);
    expect(result.rows[2].errors.join()).toMatch(/row 2/);
    expect(result.rows[3].action).toBe('create');
  });
  it('requires explicit resolution of same-name matches and rejects forged or conflicting choices', () => {
    const state = { players: [player] };
    expect(review({}, state)).toMatchObject({
      action: 'review',
      matches: [{ id: player.id, dateOfBirth: player.dateOfBirth }],
    });
    expect(review({ playerId: player.id }, state).action).toBe('reuse');
    expect(review({ playerId: randomUUID() }, state).action).toBe('error');
    expect(review({ createNew: true, playerId: player.id }, state).action).toBe('error');
    expect(review({ dateOfBirth: '2009-07-01', playerId: player.id }, state).action).toBe('error');
    expect(review({ dateOfBirth: '2009-07-01', createNew: true }, state).action).toBe('create');
  });
  it('hides restricted matches and blocks re-creation or explicit reuse', () => {
    for (const choice of [{}, { playerId: player.id }, { createNew: true }]) {
      expect(review(choice, { players: [{ ...player, restricted: true }] })).toMatchObject({
        action: 'error',
        matches: [],
      });
    }
  });
  it('skips identical registrations and never transfers or changes an existing jersey', () => {
    const state = {
      players: [player],
      registrations: [{ playerId: player.id, seasonTeamId: team.id, jerseyNumber: 0 }],
    };
    expect(review({}, state).action).toBe('skip');
    expect(review({ playerId: player.id }, state).action).toBe('skip');
    expect(review({ jerseyNumber: '2' }, state).action).toBe('error');
    expect(review({ division: 'Open', createNew: true }, state).action).toBe('error');
    expect(review({ firstName: 'Other' }, state).action).toBe('error');
    expect(review({ firstName: 'Other', division: 'Open' }, state).action).toBe('create');
  });
});

describe('roster import transport', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const validate = (rows: unknown[], type: typeof ImportBody = ImportBody) =>
    pipe.transform({ rows }, { type: 'body', metatype: type });
  it('rejects malformed, repeated, oversized or empty rows and missing commit credentials', async () => {
    for (const rows of [
      [],
      [null],
      [[row]],
      [row, row],
      [{ ...row, row: 0 }],
      [{ ...row, playerId: null }],
      [{ ...row, createNew: 'false' }],
      [{ ...row, organization: 'other' }],
      Array.from({ length: 1001 }, (_, index) => ({ ...row, row: index + 1 })),
    ]) {
      await expect(validate(rows)).rejects.toMatchObject({ status: 400 });
    }
    await expect(validate([row], ImportCommit)).rejects.toMatchObject({ status: 400 });
    await expect(validate([row])).resolves.toMatchObject({ rows: [row] });
  });
});
