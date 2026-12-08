import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsDate,
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  MaxDate,
  Min,
  MinDate,
} from 'class-validator';
import {
  BROWSER_ACCESS_AUDIT_ACTIONS,
  BrowserAccessAuditAction,
  STUDENT_SEARCH_SCREENS,
  StudentSearchScreen,
} from '../access-audit.types';

const INT_MAX = 2147483647;

/** A reported time outside this range cannot belong to a real event. */
const OCCURRED_AT_MIN = new Date('2000-01-01T00:00:00.000Z');
const OCCURRED_AT_MAX = new Date('2100-01-01T00:00:00.000Z');

/**
 * An access observed by the web client. The fields each action takes are checked
 * when the event is recorded; there is no field for text typed by the user.
 */
export class AccessEventDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Identifier the client generates for the event. A retry repeats it.',
  })
  @IsUUID()
  eventId!: string;

  @ApiProperty({ enum: BROWSER_ACCESS_AUDIT_ACTIONS })
  @IsIn(BROWSER_ACCESS_AUDIT_ACTIONS)
  action!: BrowserAccessAuditAction;

  @ApiPropertyOptional({
    format: 'date-time',
    description: 'When the event happened, by the clock of the client',
  })
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  @MinDate(OCCURRED_AT_MIN)
  @MaxDate(OCCURRED_AT_MAX)
  occurredAt?: Date;

  @ApiPropertyOptional({ description: 'Recording played or downloaded' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(INT_MAX)
  recordingId?: number;

  @ApiPropertyOptional({ description: 'Class of the exported summary or of the searched table' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(INT_MAX)
  classId?: number;

  @ApiPropertyOptional({ enum: STUDENT_SEARCH_SCREENS, description: 'Screen of the search' })
  @IsOptional()
  @IsIn(STUDENT_SEARCH_SCREENS)
  screen?: StudentSearchScreen;

  @ApiPropertyOptional({ description: 'Rows matched by the search, or rows exported' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT_MAX)
  recordCount?: number;

  @ApiPropertyOptional({ description: 'Rows loaded in the searched table' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(INT_MAX)
  loadedCount?: number;
}
