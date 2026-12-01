import { ArrayMaxSize, ArrayNotEmpty, ArrayUnique, IsArray, IsBoolean, IsDateString, IsDefined, IsEmail, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { SLUG_MAX, SLUG_MIN, SLUG_PATTERN } from './slug';
import { TEAM_OR_SLOT } from './bracket';

const positions = ['point_guard', 'shooting_guard', 'small_forward', 'power_forward', 'center'];

export class NameDto {
  @IsString() @MinLength(1) @MaxLength(120) name!: string;
}
export class LeagueDto extends NameDto {
  @IsOptional() @IsString() @MaxLength(160) location?: string | null;
  @IsOptional() @IsString() @MaxLength(100) timeZone?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(8) periodCount?: number;
  @IsOptional() @IsInt() @Min(1) @Max(30) periodMinutes?: number;
  @IsOptional() @IsInt() @Min(1) @Max(15) overtimeMinutes?: number;
  @IsOptional() @IsInt() @Min(1) @Max(10) bonusFouls?: number;
}
export class ArchivedFilterDto {
  @IsOptional() @IsIn(['true', 'false']) archived?: 'true' | 'false';
}
export class PublicationDto {
  @IsBoolean() published!: boolean;
  @IsOptional() @IsString() @MinLength(SLUG_MIN) @MaxLength(SLUG_MAX) @Matches(SLUG_PATTERN, { message: 'Use lowercase letters, numbers and single hyphens' }) slug?: string;
}
export class ConfirmDeleteDto {
  @IsString() @MinLength(1) @MaxLength(200) confirmName!: string;
}
export class TeamDto extends NameDto {
  @IsOptional() @IsString() @MaxLength(12) abbreviation?: string | null;
}
export class CreateTeamDto extends TeamDto {
  @IsUUID() seasonId!: string;
  @IsOptional() @IsUUID() divisionId?: string;
  @IsOptional() @IsArray() @ArrayNotEmpty() @ArrayUnique() @IsUUID('all', { each: true }) divisionIds?: string[];
}
export class DivisionDto extends NameDto {
  @IsOptional() @IsInt() @Min(1) @Max(150) minAge?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(150) maxAge?: number | null;
}
export class UpdateDivisionDto {
  @ValidateIf((_, value) => value !== undefined) @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @IsOptional() @IsInt() @Min(1) @Max(150) minAge?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(150) maxAge?: number | null;
}
export class DivisionFilterDto {
  @IsOptional() @IsUUID() divisionId?: string;
}
export class PlayerDto {
  @IsString() @MinLength(1) @MaxLength(80) firstName!: string;
  @IsString() @MinLength(1) @MaxLength(80) lastName!: string;
  @IsDateString({ strict: true }) dateOfBirth!: string;
  @IsOptional() @IsIn(positions) position?: string | null;
}
export class UpdatePlayerDto {
  @ValidateIf((_, value) => value !== undefined) @IsString() @MinLength(1) @MaxLength(80) firstName?: string;
  @ValidateIf((_, value) => value !== undefined) @IsString() @MinLength(1) @MaxLength(80) lastName?: string;
  @ValidateIf((_, value) => value !== undefined) @IsDateString({ strict: true }) dateOfBirth?: string;
  @IsOptional() @IsIn(positions) position?: string | null;
}
export class SeasonDto extends NameDto {
  @IsOptional() @IsDateString({ strict: true }) startDate?: string | null;
  @IsOptional() @IsDateString({ strict: true }) endDate?: string | null;
}
export class SeasonFilterDto {
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsIn(['draft', 'active', 'completed']) status?: 'draft' | 'active' | 'completed';
  @IsOptional() @IsIn(['true', 'false']) archived?: 'true' | 'false';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
}
export class OrganizationSeasonFilterDto extends SeasonFilterDto {
  @IsOptional() @IsUUID() leagueId?: string;
  @IsOptional() @IsIn(['name', 'league', 'status', 'startDate', 'endDate']) sortBy?: 'name' | 'league' | 'status' | 'startDate' | 'endDate';
  @IsOptional() @IsIn(['asc', 'desc']) sortDir?: 'asc' | 'desc';
}
export class OrganizationTeamFilterDto {
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsUUID() leagueId?: string;
  @IsOptional() @IsUUID() seasonId?: string;
  @IsOptional() @IsUUID() divisionId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
  @IsOptional() @IsIn(['name', 'league', 'season', 'division', 'status']) sortBy?: 'name' | 'league' | 'season' | 'division' | 'status';
  @IsOptional() @IsIn(['asc', 'desc']) sortDir?: 'asc' | 'desc';
}
export class OrganizationVenueFilterDto {
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsUUID() leagueId?: string;
}
export class StatusDto {
  @IsIn(['draft', 'active', 'completed']) status!: 'draft' | 'active' | 'completed';
}
export class TeamRegistrationDto {
  @IsUUID() teamId!: string;
  @IsOptional() @IsUUID() divisionId?: string;
}
export class MoveTeamRegistrationDto {
  @IsUUID() divisionId!: string;
}
export class RosterDto {
  @IsUUID() playerId!: string;
  @IsOptional() @IsInt() @Min(0) @Max(999) jerseyNumber?: number | null;
}
export class RosterFilterDto {
  @IsOptional() @IsString() @MaxLength(161) search?: string;
}
export class JerseyDto {
  @IsOptional() @IsUUID() seasonTeamId?: string;
  @IsOptional() @IsInt() @Min(0) @Max(999) jerseyNumber?: number | null;
}
export class VenueDto extends NameDto {
  @IsOptional() @IsString() @MaxLength(250) address?: string | null;
}
export class GameDto {
  // Optional when editing: a generated game keeps its teams, and a playoff game may still wait for a semifinal.
  @IsOptional() @IsUUID() homeTeamId?: string;
  @IsOptional() @IsUUID() awayTeamId?: string;
  @IsDateString({ strict: true }) scheduledAt!: string;
  @IsOptional() @IsUUID() venueId?: string | null;
  @ValidateIf((_object, value) => value !== undefined) @IsInt() @Min(1) @Max(1440) durationMinutes?: number;
}
export class GameFilterDto extends DivisionFilterDto {
  @IsOptional() @IsIn(['season']) scope?: 'season';
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsIn(['scheduled', 'completed']) status?: 'scheduled' | 'completed';
  @IsOptional() @IsUUID() teamId?: string;
  @IsOptional() @IsUUID() venueId?: string;
  @IsOptional() @IsDateString({ strict: true }) from?: string;
  @IsOptional() @IsDateString({ strict: true }) to?: string;
  @IsOptional() @IsIn(['asc', 'desc']) sort?: 'asc' | 'desc';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
}
export class ScoreDto {
  @IsInt() @Min(0) @Max(9999) homeScore!: number;
  @IsInt() @Min(0) @Max(9999) awayScore!: number;
}

export class ScheduleWindowDto {
  @IsArray() @ArrayNotEmpty() @ArrayUnique() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) weekdays!: number[];
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) startTime!: string;
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) endTime!: string;
}
export class TeamUnavailabilityDto {
  @IsUUID() teamId!: string;
  @IsArray() @ArrayMaxSize(366) @ArrayUnique() @Matches(/^\d{4}-\d{2}-\d{2}$/, { each: true }) dates!: string[];
}
export class ScheduleAvailabilityDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/) startDate!: string;
  @Matches(/^\d{4}-\d{2}-\d{2}$/) endDate!: string;
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => ScheduleWindowDto) windows!: ScheduleWindowDto[];
  @IsString() @MinLength(1) @MaxLength(100) timeZone!: string;
  @IsArray() @ArrayNotEmpty() @ArrayUnique() @ArrayMaxSize(100) @IsUUID('all', { each: true }) venueIds!: string[];
  @IsInt() @Min(1) @Max(1440) durationMinutes!: number;
  @IsInt() @Min(0) @Max(10080) restMinutes!: number;
  @IsOptional() @IsArray() @ArrayMaxSize(366) @ArrayUnique() @Matches(/^\d{4}-\d{2}-\d{2}$/, { each: true }) blackoutDates?: string[];
  @IsOptional() @IsIn(['weekly', 'spread', 'compact']) pace?: 'weekly' | 'spread' | 'compact';
  @IsOptional() @IsInt() @Min(1) @Max(10) maxGamesPerTeamPerDay?: number;
  @IsOptional() @IsInt() @Min(0) @Max(240) changeoverMinutes?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => TeamUnavailabilityDto) teamUnavailability?: TeamUnavailabilityDto[];
}
export class ScheduleGameDto {
  @IsString() @Matches(TEAM_OR_SLOT) homeTeamId!: string;
  @IsString() @Matches(TEAM_OR_SLOT) awayTeamId!: string;
  @IsInt() @Min(1) @Max(500) round!: number;
  @IsIn(['preliminary', 'quarterfinal', 'semifinal', 'final', 'third_place']) stage!: 'preliminary' | 'quarterfinal' | 'semifinal' | 'final' | 'third_place';
  @IsDateString({ strict: true }) @Matches(/(?:Z|[+-]\d\d:\d\d)$/) scheduledAt!: string;
  @IsUUID() venueId!: string;
  @IsInt() @Min(1) @Max(1440) durationMinutes!: number;
  @IsOptional() @IsString() @MaxLength(120) homeName?: string;
  @IsOptional() @IsString() @MaxLength(120) awayName?: string;
}
export class ScheduleAvailabilityRequestDto {
  @IsDefined() @ValidateNested() @Type(() => ScheduleAvailabilityDto) availability!: ScheduleAvailabilityDto;
}
export class PlayoffDatesDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/) startDate!: string;
  @Matches(/^\d{4}-\d{2}-\d{2}$/) endDate!: string;
}
export class SchedulePreviewDto extends ScheduleAvailabilityRequestDto {
  @IsIn(['single', 'double']) format!: 'single' | 'double';
  // Playoffs bracket the top four or top eight teams of each division (top four when a division has fewer than eight).
  // Season generation schedules the bracket within playoffDates, after the round robin; division generation only records the choice.
  @IsOptional() @IsBoolean() playoffs?: boolean;
  @IsOptional() @IsIn([4, 8]) playoffTeams?: 4 | 8;
  @IsOptional() @IsBoolean() thirdPlace?: boolean;
  @IsOptional() @ValidateNested() @Type(() => PlayoffDatesDto) playoffDates?: PlayoffDatesDto;
}
export class ScheduleSaveDto extends SchedulePreviewDto {
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => ScheduleGameDto) games!: ScheduleGameDto[];
}
// Playoff requests choose the bracket size and the third-place game; when omitted, the division's saved choices apply.
export class PlayoffOptionsDto extends ScheduleAvailabilityRequestDto {
  @IsOptional() @IsIn([4, 8]) playoffTeams?: 4 | 8;
  @IsOptional() @IsBoolean() thirdPlace?: boolean;
}
export class PlayoffSaveDto extends PlayoffOptionsDto {
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(8) @ValidateNested({ each: true }) @Type(() => ScheduleGameDto) games!: ScheduleGameDto[];
}
export class SeasonScheduleGameDto extends ScheduleGameDto {
  @IsUUID() divisionId!: string;
  @IsOptional() @IsString() @MaxLength(120) divisionName?: string;
}
export class SeasonScheduleSaveDto extends SchedulePreviewDto {
  @IsArray() @ArrayNotEmpty() @ArrayUnique() @ArrayMaxSize(5000) @IsUUID('all', { each: true }) divisionIds!: string[];
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(5000) @ValidateNested({ each: true }) @Type(() => SeasonScheduleGameDto) games!: SeasonScheduleGameDto[];
}
export class SeasonSchedulePreviewDto extends SchedulePreviewDto {
  @IsOptional() @IsArray() @ArrayMaxSize(5000) @ValidateNested({ each: true }) @Type(() => SeasonScheduleGameDto) pinned?: SeasonScheduleGameDto[];
}
export class ScheduleFixtureDto {
  @IsUUID() divisionId!: string;
  @IsString() @Matches(TEAM_OR_SLOT) homeTeamId!: string;
  @IsString() @Matches(TEAM_OR_SLOT) awayTeamId!: string;
  @IsInt() @Min(1) @Max(500) round!: number;
  @IsIn(['preliminary', 'quarterfinal', 'semifinal', 'final', 'third_place']) stage!: 'preliminary' | 'quarterfinal' | 'semifinal' | 'final' | 'third_place';
}
export class ScheduleSuggestTargetDto {
  @IsOptional() @IsInt() @Min(0) @Max(4999) index?: number;
  @IsOptional() @ValidateNested() @Type(() => ScheduleFixtureDto) game?: ScheduleFixtureDto;
}
export class SeasonScheduleSuggestDto extends SchedulePreviewDto {
  @IsArray() @ArrayNotEmpty() @ArrayUnique() @ArrayMaxSize(5000) @IsUUID('all', { each: true }) divisionIds!: string[];
  @IsArray() @ArrayMaxSize(5000) @ValidateNested({ each: true }) @Type(() => SeasonScheduleGameDto) games!: SeasonScheduleGameDto[];
  @IsDefined() @ValidateNested() @Type(() => ScheduleSuggestTargetDto) target!: ScheduleSuggestTargetDto;
}

export class InvitationDto {
  @IsEmail() @MaxLength(320) email!: string;
}
export class InvitationTokenDto {
  @IsString() @MinLength(20) @MaxLength(200) token!: string;
}

export class LiveDeviceDto {
  @IsUUID() deviceId!: string;
  @IsOptional() @IsInt() @Min(1) epoch?: number;
}
export const TABLE_MODES = ['solo', 'split'] as const;
export type TableMode = (typeof TABLE_MODES)[number];
export class LiveStartDto extends LiveDeviceDto {
  @IsInt() @Min(1) @Max(8) periodCount!: number;
  @IsInt() @Min(1) @Max(30) periodMinutes!: number;
  @IsInt() @Min(1) @Max(15) overtimeMinutes!: number;
  @IsInt() @Min(1) @Max(10) bonusFouls!: number;
  @IsOptional() @IsBoolean() shotClockEnabled?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(120) shotClockFullSeconds?: number;
  @IsOptional() @IsInt() @Min(1) @Max(120) shotClockShortSeconds?: number;
  @IsOptional() @IsIn(TABLE_MODES) tableMode?: TableMode;
}
export class ShotClockCommandDto {
  @IsUUID() deviceId!: string;
  @IsUUID() commandId!: string;
  @IsInt() @Min(1) epoch!: number;
  @IsInt() @Min(0) @Max(120000) remainingMs!: number;
  @IsBoolean() running!: boolean;
  @IsBoolean() visible!: boolean;
  @IsDateString({ strict: true }) at!: string;
}
export class TableModeDto {
  @IsUUID() deviceId!: string;
  @IsIn(TABLE_MODES) mode!: TableMode;
}
export class LiveEventDto {
  @IsUUID() id!: string;
  @IsIn(['points', 'rebound', 'assist', 'steal', 'block', 'turnover', 'foul', 'timeout']) kind!: 'points' | 'rebound' | 'assist' | 'steal' | 'block' | 'turnover' | 'foul' | 'timeout';
  @IsOptional() @IsInt() @Min(1) @Max(3) points?: number;
  @IsUUID() seasonTeamId!: string;
  @IsOptional() @IsUUID() rosterId?: string;
  @IsInt() @Min(1) @Max(20) period!: number;
  @IsOptional() @IsInt() @Min(0) @Max(3_600_000) clockMs?: number;
  @IsDateString({ strict: true }) recordedAt!: string;
}
export class LiveEventsDto extends LiveDeviceDto {
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => LiveEventDto) events!: LiveEventDto[];
}
export class LiveParticipationDto extends LiveDeviceDto {
  @IsUUID() rosterId!: string;
  @IsIn(['played', 'dnp', 'unmarked']) status!: 'played' | 'dnp' | 'unmarked';
}
export class LiveCorrectionDto extends LiveDeviceDto {
  @IsUUID() commandId!: string;
  @IsInt() @Min(0) expectedRevision!: number;
  @IsDefined() @ValidateNested() @Type(() => LiveEventDto) event!: LiveEventDto;
  @IsOptional() @IsString() @MaxLength(240) reason?: string;
}
export class LiveClockDto extends LiveDeviceDto {
  @IsDefined() @IsInt() @Min(1) declare epoch: number;
  @IsBoolean() running!: boolean;
  @IsInt() @Min(0) @Max(3_600_000) remainingMs!: number;
  @IsDateString({ strict: true }) at!: string;
}

