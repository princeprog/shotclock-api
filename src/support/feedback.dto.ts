import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export const kinds = ['problem', 'suggestion', 'question'] as const;
export const impacts = ['blocking', 'major', 'minor'] as const;
export const statuses = ['new', 'reviewing', 'planned', 'resolved', 'declined'] as const;
export const priorities = ['urgent', 'high', 'normal', 'low'] as const;
export const views = ['awaiting', 'open', 'closed', 'all'] as const;
export type FeedbackStatus = (typeof statuses)[number];
export type FeedbackPriority = (typeof priorities)[number];

const present = (_: unknown, value: unknown) => value !== undefined;
function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

// Collected by the organizer app. The page is a path without a query or fragment, so search terms stay out.
export class FeedbackContextDto {
  @ValidateIf(present) @IsString() @Length(1, 200) @Matches(/^\/[^\s?#]*$/) page?: string;
  @ValidateIf(present) @IsString() @Length(1, 300) browser?: string;
  @ValidateIf(present) @IsString() @Matches(/^\d{2,5}x\d{2,5}$/) viewport?: string;
  @ValidateIf(present) @IsBoolean() online?: boolean;
  @ValidateIf(present) @IsString() @Matches(/^[\w-]{1,64}$/) errorReference?: string;
  @ValidateIf(present) @IsString() @Matches(/^[\w.+-]{1,64}$/) release?: string;
}

export class FeedbackDto {
  @IsIn(kinds) kind: (typeof kinds)[number];
  @ValidateIf(present) @IsIn(impacts) impact?: (typeof impacts)[number];
  @Transform(trim) @IsString() @Length(3, 140) summary: string;
  @Transform(trim) @IsString() @Length(1, 4000) details: string;
  @ValidateIf(present) @IsUUID() organizationId?: string;
  @ValidateIf(present) @ValidateNested() @Type(() => FeedbackContextDto) context?: FeedbackContextDto;
}

export class CommentDto {
  @Transform(trim) @IsString() @Length(1, 2000) body: string;
}

export class FeedbackPage {
  @Type(() => Number) @IsInt() @Min(1) @Max(100000) page = 1;
}

export class FeedbackQueue extends FeedbackPage {
  @IsIn(views) view: (typeof views)[number] = 'awaiting';
  @ValidateIf(present) @IsIn(kinds) kind?: (typeof kinds)[number];
  @ValidateIf(present) @IsIn([...priorities, 'none']) priority?: FeedbackPriority | 'none';
  @ValidateIf(present) @IsUUID() organizationId?: string;
  @ValidateIf(present) @IsString() @Matches(/^FB-[0-9A-F]{8}$/i) reference?: string;
}

export class FeedbackUpdateDto {
  @ValidateIf(present) @IsIn(statuses) status?: FeedbackStatus;
  @ValidateIf(present) @IsIn(priorities) priority?: FeedbackPriority;
  @ValidateIf(present) @Transform(trim) @IsString() @Length(1, 2000) reply?: string;
  @ValidateIf(present) @Transform(trim) @IsString() @Length(1, 2000) note?: string;
}
