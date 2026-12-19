import { Type } from 'class-transformer';
import {
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { EmailDto } from '../auth/auth.dto';
import { BadRequestException } from '@nestjs/common';
export function required(value: string) {
  if (!value.trim()) throw new BadRequestException('A non-empty value is required');
  return value.trim();
}
export class CreateInvite extends EmailDto {
  @IsString() @MaxLength(120) organizationName: string;
}
export class ResendInvite {
  @IsOptional() @IsEmail() @MaxLength(254) email?: string;
}
export class Suspend {
  @IsString() @MaxLength(500) reason: string;
}
export class Page {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000000) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize = 20;
  @IsOptional() @IsString() @MaxLength(254) search?: string;
}
export class Orgs extends Page {
  @IsOptional() @IsIn(['active', 'suspended', 'archived']) status?: string;
  @IsOptional() @IsIn(['name', 'createdAt']) sort?: string;
  @IsOptional() @IsIn(['asc', 'desc']) order?: 'asc' | 'desc';
}
export class Users extends Page {
  @IsOptional() @IsIn(['owner', 'admin', 'scorekeeper']) role?: string;
  @IsOptional() @IsIn(['true', 'false']) verified?: string;
}
export class Invites extends Page {
  @IsOptional() @IsIn(['onboarding', 'transfer']) type?: string;
  @IsOptional() @IsIn(['pending', 'accepted', 'expired', 'revoked']) status?: string;
}
export class Activity extends Page {
  @IsOptional() @IsUUID() organizationId?: string;
  @IsOptional() @IsString() @MaxLength(120) action?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsDateString({ strict: true }) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsDateString({ strict: true }) to?: string;
}
