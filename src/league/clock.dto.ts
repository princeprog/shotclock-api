import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { LiveDeviceDto } from './league.dto';
import { actions, type Action } from './timers';

export class PeriodDto extends LiveDeviceDto {
  @IsOptional() @IsInt() @Min(0) revision?: number;
  @IsOptional() @IsBoolean() early?: boolean;
  // The period the device is ending, so a retry after a lost response cannot end the next one too.
  @IsOptional() @IsInt() @Min(1) @Max(20) period?: number;
}
export class FinishDto extends PeriodDto {
  // Players who appeared without a recorded play. Anyone with a counted play is included automatically.
  // Older consoles leave this out and keep the participation they saved during the game.
  @IsOptional() @IsArray() @ArrayMaxSize(150) @IsUUID(undefined, { each: true }) played?: string[];
}
export class ControlDto extends LiveDeviceDto {
  @IsInt() @Min(1) epoch!: number;
}
export class ClaimDto extends ControlDto {
  @IsOptional() @IsBoolean() takeover?: boolean;
}
// Spectators always see the shot clock, so it can no longer be hidden. Showing it restores one hidden earlier.
const commandActions = [...actions.filter((action) => action !== 'hideShot'), 'requestTimeout', 'withdrawTimeout'];
export class CommandDto extends ControlDto {
  @IsUUID() commandId!: string;
  @IsInt() @Min(0) revision!: number;
  @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) at!: number;
  @IsIn(commandActions) action!: Action | 'requestTimeout' | 'withdrawTimeout';
  @IsOptional() @IsInt() @Min(0) @Max(1800000) ms?: number;
  @IsOptional() @IsUUID() timeoutId?: string;
  @IsOptional() @IsUUID() scorerClaimId?: string;
  @IsOptional() @IsUUID() seasonTeamId?: string;
  @IsOptional() @IsInt() @Min(1) @Max(20) period?: number;
}
