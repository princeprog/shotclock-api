import { BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayNotEmpty, ArrayUnique, IsArray, IsBoolean, IsDateString, IsIn, IsString, IsUUID, Matches, ValidateIf } from 'class-validator';

const fields = ['name', 'jersey', 'stats', 'plays'] as const;

export class RecordConsentDto {
  @IsUUID() playerId!: string;
  @IsArray() @ArrayNotEmpty() @ArrayUnique() @ArrayMaxSize(fields.length)
  @IsIn(fields, { each: true }) approvedFields!: (typeof fields)[number][];
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsBoolean() allowDownloads?: boolean;
  @IsDateString({ strict: true }) @Matches(/^(?!0000)\d{4}-\d{2}-\d{2}$/)
  consentDate!: string;
  @IsIn(['adult', 'guardian']) authority!: 'adult' | 'guardian';
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @Matches(/^[\p{L}\p{N}][\p{L}\p{N} ._/#-]{0,119}$/u, {
    message: 'Enter a short record reference, without links, attachments or contact details.',
  })
  evidenceReference!: string;
  @IsDateString({ strict: true, strictSeparator: true })
  @Matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/)
  expiresAt!: string;
}

// Use the age when consent was given. A missing date never establishes adulthood.
export function validateConsent(dto: RecordConsentDto, birth: string | null, today: string, now = Date.now()) {
  if (dto.consentDate > today || (birth && dto.consentDate < birth)) {
    throw new BadRequestException('Check the date consent was given.');
  }
  const adult = birth && Number(dto.consentDate.slice(0, 4)) - Number(birth.slice(0, 4))
    - Number(dto.consentDate.slice(5) < birth.slice(5)) >= 18;
  if (!adult && dto.authority !== 'guardian') {
    throw new BadRequestException('Guardian consent is required for minors or an unverified age.');
  }
  if (dto.allowDownloads && !(dto.approvedFields.includes('name') && dto.approvedFields.includes('stats'))) {
    throw new BadRequestException('Shareable reports require permission for player name and game statistics.');
  }
  if (!(Date.parse(dto.expiresAt) > now)) throw new BadRequestException('Choose an expiry in the future.');
}
