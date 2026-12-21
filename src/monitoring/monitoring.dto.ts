import { Type } from 'class-transformer';
import { IsIn, IsInt, IsString, Length, Matches, Max, Min, ValidateIf } from 'class-validator';

const present = (_: unknown, value: unknown) => value !== undefined;

export class ErrorQuery {
  @Type(() => Number) @IsInt() @Min(1) @Max(100000) page = 1;
  @IsIn(['open', 'resolved', 'all']) status: 'open' | 'resolved' | 'all' = 'open';
  @ValidateIf(present) @IsIn(['api', 'organizer']) source?: 'api' | 'organizer';
  @ValidateIf(present) @IsString() @Matches(/^ERR-[0-9A-F]{8}$/i) reference?: string;
}

// A page error from the organizer app. The page is a path only, without a query or fragment.
export class ClientErrorDto {
  @IsString() @Matches(/^[\w$.]{1,100}$/) name: string;
  @IsString() @Length(1, 1000) message: string;
  @IsString() @Length(1, 200) @Matches(/^\/[^\s?#]*$/) page: string;
  @ValidateIf(present) @IsString() @Length(1, 4000) stack?: string;
}
