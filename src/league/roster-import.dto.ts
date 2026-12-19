import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsObject,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const supplied = (_: unknown, value: unknown) => value !== undefined;

// Allow invalid spreadsheet cells through to the row review, within transport limits.
export class ImportRow {
  @IsInt() @Min(1) @Max(Number.MAX_SAFE_INTEGER) row!: number;
  @IsString() @MaxLength(512) team!: string;
  @IsString() @MaxLength(512) division!: string;
  @IsString() @MaxLength(512) firstName!: string;
  @IsString() @MaxLength(512) lastName!: string;
  @IsString() @MaxLength(512) dateOfBirth!: string;
  @IsString() @MaxLength(512) position!: string;
  @IsString() @MaxLength(512) jerseyNumber!: string;
  @ValidateIf(supplied) @IsUUID() seasonTeamId?: string;
  @ValidateIf(supplied) @IsUUID() playerId?: string;
  @ValidateIf(supplied) @IsBoolean() createNew?: boolean;
}

export class ImportBody {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(1000)
  @ArrayUnique((row: ImportRow) => row?.row)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ImportRow)
  rows!: ImportRow[];
  @ValidateIf(supplied) @IsUUID() seasonTeamId?: string;
}

export class ImportCommit extends ImportBody {
  @IsUUID() requestId!: string;
  @IsString() @Matches(/^[a-f0-9]{64}$/) revision!: string;
}

export type ImportReview = {
  revision: string;
  teams: { id: string; name: string; division: string }[];
  rows: {
    row: number;
    action: 'create' | 'reuse' | 'skip' | 'review' | 'error';
    errors: string[];
    seasonTeamId?: string;
    matches: { id: string; name: string; dateOfBirth: string | null }[];
  }[];
};

export type ImportSummary = { created: number; reused: number; skipped: number };
