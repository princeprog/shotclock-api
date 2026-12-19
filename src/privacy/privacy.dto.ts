import { Transform, Type } from 'class-transformer';
import { Equals, IsIn, IsInt, IsString, IsUUID, Length, Max, Min, ValidateIf } from 'class-validator';

export const versions = { termsVersion: '2026-12-19-draft.1', noticeVersion: '2026-12-19-draft.1' } as const;
const statuses = ['pending_verification', 'verified', 'restricted', 'resolved', 'declined'] as const;
const kinds = ['access', 'rectification', 'withdrawal', 'deletion'] as const;
const actions = ['verify', 'restrict', 'resolve', 'decline', 'anonymize'] as const;
const methods = ['known_contact', 'in_person', 'guardian_or_representative'] as const;

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}
const present = (_: unknown, value: unknown) => value !== undefined;

export class AcceptanceDto {
  @IsString() @Length(1, 64) termsVersion: string;
  @IsString() @Length(1, 64) noticeVersion: string;
  @Equals(true) acceptTerms: boolean;
  @Equals(true) acknowledgeNotice: boolean;
}

export class PrivacyRequestDto {
  @IsIn(kinds) kind: (typeof kinds)[number];
  @Transform(trim) @IsString() @Length(1, 1000) details: string;
  @ValidateIf(present) @IsUUID() organizationId?: string;
  @ValidateIf(present) @IsUUID() playerId?: string;
}

export class RequestsPage {
  @Type(() => Number) @IsInt() @Min(1) @Max(100000) page = 1;
}

export class ReviewQueue extends RequestsPage {
  @ValidateIf(present) @IsIn(statuses) status?: (typeof statuses)[number];
}

export class ReviewDto {
  @IsIn(actions) action: (typeof actions)[number];
  @Transform(trim) @IsString() @Length(5, 900) note: string;
  @ValidateIf(present) @IsIn(methods) method?: (typeof methods)[number];
  @ValidateIf(present) @Equals(true) confirmed?: boolean;
  @ValidateIf(present) @Transform(trim) @IsString() @Length(5, 1000) resolution?: string;
}
