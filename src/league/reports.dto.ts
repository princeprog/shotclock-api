import { IsIn, IsISO8601, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';

const formats = ['xlsx', 'csv', 'print'] as const;
type Format = typeof formats[number];
const zone = /T.*(?:Z|[+-]\d\d:\d\d)$/;

class AudienceQuery {
  @IsIn(['internal', 'shareable']) audience!: 'internal' | 'shareable';
}

export class ScoresheetQuery extends AudienceQuery {
  @IsOptional() @IsIn(['print']) format?: 'print';
}

export class StandingsQuery extends AudienceQuery {
  @IsOptional() @IsIn(formats) format?: Format;
  @IsOptional() @IsUUID() divisionId?: string;
}

export class ScheduleQuery extends StandingsQuery {
  @IsOptional() @IsIn(['scheduled', 'completed']) status?: 'scheduled' | 'completed';
  @IsOptional() @IsISO8601({ strict: true }) @Matches(zone) from?: string;
  @IsOptional() @IsISO8601({ strict: true }) @Matches(zone) to?: string;
}

export class PlayerStatsQuery extends StandingsQuery {
  @IsOptional() @IsUUID() teamId?: string;
  @IsOptional() @IsString() @MaxLength(200) search?: string;
}
