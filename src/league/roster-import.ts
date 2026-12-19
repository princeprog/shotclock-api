import { BadRequestException } from '@nestjs/common';
import { eligible } from './roster-eligibility';
import type { ImportBody, ImportReview, ImportRow } from './roster-import.dto';

type Team = ImportReview['teams'][number] & { minAge: number | null; maxAge: number | null };
type Player = {
  id: string;
  firstName: string;
  lastName: string;
  dateOfBirth: string | null;
  restricted: boolean;
};
type Registration = { playerId: string; seasonTeamId: string; jerseyNumber: number | null };
export type ImportContext = {
  start: string | null;
  teams: Team[];
  players: Player[];
  registrations: Registration[];
};
type ReviewRow = ImportReview['rows'][number];
type Entry = {
  seasonTeamId: string;
  playerId?: string;
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  position: string | null;
  jerseyNumber: number | null;
};

const positions = new Map([
  ['pg', 'point_guard'],
  ['sg', 'shooting_guard'],
  ['sf', 'small_forward'],
  ['pf', 'power_forward'],
  ['c', 'center'],
]);
for (const name of positions.values()) positions.set(name, name);

export function compact(value: string) {
  return value.normalize('NFC').toLowerCase().replace(/\s+/g, '');
}
function teamKey(team: string, division: string) {
  return JSON.stringify([compact(team), compact(division)]);
}
function personKey(person: Pick<Player, 'firstName' | 'lastName'>) {
  return compact(person.firstName) + ' ' + compact(person.lastName);
}
function groupBy<T>(values: T[], keyOf: (value: T) => string) {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const key = keyOf(value);
    const items = groups.get(key);
    if (items) items.push(value);
    else groups.set(key, [value]);
  }
  return groups;
}
function duplicate(index: Map<string, number>, key: string, row: ReviewRow, label: string) {
  const first = index.get(key);
  if (first !== undefined) row.errors.push(`${label} also appears on row ${first}.`);
  else index.set(key, row.row);
}

function resolvePlayer(
  input: ImportRow,
  birth: string,
  matches: Player[],
  registrations: Map<string, Registration>,
  result: ReviewRow,
) {
  const errors = result.errors;
  if (matches.some((p) => p.restricted && (!p.dateOfBirth || p.dateOfBirth === birth))) {
    errors.push('This player is unavailable for import.');
    return;
  }
  const visible = matches.filter((p) => !p.restricted);
  result.matches = visible.map((p) => ({
    id: p.id,
    name: `${p.firstName.trim()} ${p.lastName.trim()}`,
    dateOfBirth: p.dateOfBirth,
  }));
  if (input.playerId) {
    const selected = visible.find((p) => p.id === input.playerId?.toLowerCase());
    if (!selected || selected.dateOfBirth !== birth || input.createNew) {
      errors.push('Choose a matching player with the same date of birth.');
      return;
    }
    return selected.id;
  }
  // An exact registration is a no-op. Never create a second profile to move teams.
  const exact = visible.filter((p) => p.dateOfBirth === birth);
  if (exact.length === 1 && registrations.has(exact[0].id)) return exact[0].id;
  if (input.createNew && exact.some((p) => registrations.has(p.id))) {
    errors.push('A matching player already has a roster registration this season.');
  }
  if (visible.length && !input.createNew) result.action = 'review';
}

// Preview and commit use this same read-only plan. Only entries with no errors
// or pending identity decisions can reach the bulk insert.
export function prepareImport(body: ImportBody, context: ImportContext) {
  const byId = new Map(context.teams.map((t) => [t.id, t]));
  const byName = groupBy(context.teams, (t) => teamKey(t.name, t.division));
  const people = groupBy(context.players, personKey);
  const registrations = new Map(context.registrations.map((r) => [r.playerId, r]));
  const jerseys = new Map(
    context.registrations
      .filter((r) => r.jerseyNumber !== null)
      .map((r) => [`${r.seasonTeamId}:${r.jerseyNumber}`, r.playerId]),
  );
  const sheetPlayers = new Map<string, number>();
  const sheetJerseys = new Map<string, number>();
  const entries: Entry[] = [];
  const locked = body.seasonTeamId?.toLowerCase();

  const rows = body.rows.map((input) => {
    const row: ReviewRow = { row: input.row, action: 'create', errors: [], matches: [] };
    const errors = row.errors;
    const selected = input.seasonTeamId?.toLowerCase();
    if (locked && selected && locked !== selected) errors.push('This import is locked to a different team.');
    const target = locked ?? selected;
    const candidates = byName.get(teamKey(input.team, input.division));
    const team = target ? byId.get(target) : candidates?.length === 1 ? candidates[0] : undefined;
    if (!team) errors.push('Choose a registered team and division for this season.');
    else row.seasonTeamId = team.id;

    const firstName = input.firstName.trim(),
      lastName = input.lastName.trim();
    for (const [label, value] of [
      ['First name', firstName],
      ['Last name', lastName],
    ]) {
      if (!value || Array.from(value).length > 80 || value.includes('\0') || /\p{Surrogate}/u.test(value))
        errors.push(`${label} must contain 1 to 80 valid characters.`);
    }
    const dateOfBirth = input.dateOfBirth.trim();
    try {
      eligible(dateOfBirth, context.start, team?.minAge ?? null, team?.maxAge ?? null);
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      errors.push(error.message);
    }
    const rawPosition = input.position.trim().toLowerCase().replace(/\s+/g, '_');
    const position = positions.get(rawPosition) ?? null;
    if (rawPosition && !position) errors.push('Enter PG, SG, SF, PF, C or the full position name.');
    const jersey = input.jerseyNumber.trim();
    const jerseyNumber = /^\d{1,3}$/.test(jersey) ? Number(jersey) : null;
    if (jersey && jerseyNumber === null) errors.push('Use a whole jersey number from 0 to 999.');

    const key = personKey(input);
    duplicate(sheetPlayers, JSON.stringify([key, dateOfBirth]), row, 'This player');
    const playerId = resolvePlayer(input, dateOfBirth, people.get(key) ?? [], registrations, row);
    const registration = playerId && registrations.get(playerId);
    if (registration) {
      if (registration.seasonTeamId !== team?.id)
        errors.push('This player is already on another team this season.');
      else if (jerseyNumber !== null && registration.jerseyNumber !== jerseyNumber)
        errors.push('The registered jersey is different. Edit the roster to change it.');
      else row.action = 'skip';
    } else if (playerId) row.action = 'reuse';

    if (team && jerseyNumber !== null) {
      const jerseyKey = `${team.id}:${jerseyNumber}`;
      duplicate(sheetJerseys, jerseyKey, row, 'This jersey number');
      const assigned = jerseys.get(jerseyKey);
      if (assigned && assigned !== playerId)
        errors.push('This jersey number is already assigned on this team.');
    }
    if (errors.length) row.action = 'error';
    if (team && (row.action === 'create' || row.action === 'reuse')) {
      entries.push({
        seasonTeamId: team.id,
        playerId,
        firstName,
        lastName,
        dateOfBirth,
        position,
        jerseyNumber,
      });
    }
    return row;
  });
  const teams = context.teams.map(({ id, name, division }) => ({ id, name, division }));
  return { rows, teams, entries };
}
