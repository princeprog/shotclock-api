import { BadRequestException } from '@nestjs/common';

export function calendarDate(value: string, now = Date.now()) {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    value.startsWith('0000-') ||
    Number.isNaN(Date.parse(value)) ||
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value
  )
    throw new BadRequestException('A valid calendar date is required');
  const latestCivilDate = new Date(now + 14 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (value > latestCivilDate) throw new BadRequestException('Date of birth cannot be in the future');
  return value;
}

export function eligible(
  birth: string | null,
  start: string | null,
  minAge: number | null,
  maxAge: number | null,
) {
  if (!birth) throw new BadRequestException('Player date of birth is required');
  calendarDate(birth);
  if (start && birth > start) throw new BadRequestException('Player was not born when the season started');
  if (minAge === null && maxAge === null) return;
  if (!start) throw new BadRequestException('A valid season start date is required');
  const years =
    Number(start.slice(0, 4)) - Number(birth.slice(0, 4)) - (start.slice(5) < birth.slice(5) ? 1 : 0);
  if ((minAge !== null && years < minAge) || (maxAge !== null && years >= maxAge))
    throw new BadRequestException('Player is not eligible for this division');
}
