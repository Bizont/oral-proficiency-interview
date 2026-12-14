import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AccessAuditReportService } from './access-audit-report.service';
import { AccessEventDto } from './dto/access-event.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser, AuthUser } from '../../common/decorators/current-user.decorator';

@ApiTags('Audit')
@ApiBearerAuth('access-token')
@Controller('audit')
export class AccessAuditController {
  constructor(private readonly accessAuditReportService: AccessAuditReportService) {}

  /**
   * POST /audit/access-events
   * Receives an access to student data that only the web client can observe: the
   * playback or download of a recording, a student search, or the CSV or print
   * action of a class summary.
   */
  @Post('access-events')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Roles('EVALUATOR', 'COORDINATOR', 'ADMIN')
  @ApiOperation({ summary: 'Report an access to student data observed by the web client' })
  @ApiNoContentResponse({
    description: 'The event is stored. A repeated report of the same event is stored once.',
  })
  async reportAccessEvent(
    @Body() event: AccessEventDto,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    await this.accessAuditReportService.record(user, event);
  }
}
