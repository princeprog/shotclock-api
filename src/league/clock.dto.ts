import { IsBoolean, IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { LiveDeviceDto } from './league.dto';
import { actions, type Action } from './timers';

export class PeriodDto extends LiveDeviceDto {
  @IsOptional() @IsInt() @Min(0) revision?: number;
  @IsOptional() @IsBoolean() early?: boolean;
}
export class ControlDto extends LiveDeviceDto {
  @IsInt() @Min(1) epoch!: number;
}
export class ClaimDto extends ControlDto {
  @IsOptional() @IsBoolean() takeover?: boolean;
}
export class CommandDto extends ControlDto {
  @IsUUID() commandId!: string;
  @IsInt() @Min(0) revision!: number;
  @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) at!: number;
  @IsIn(actions) action!: Action;
  @IsOptional() @IsInt() @Min(0) @Max(1800000) ms?: number;
}
