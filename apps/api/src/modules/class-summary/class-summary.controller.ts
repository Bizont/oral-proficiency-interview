import {
  Controller,
  Get,
  Param,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { ClassSummaryService } from './class-summary.service';
import { AccessAuditService } from '../audit/access-audit.service';
import { CurrentUser, AuthUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';

@ApiTags('Class Summary')
@ApiBearerAuth('access-token')
@Controller('classes')
export class ClassSummaryController {
  constructor(
    private readonly classSummaryService: ClassSummaryService,
    private readonly accessAuditService: AccessAuditService,
  ) {}

  @Get(':id/summary')
  @ApiOperation({ summary: 'Generate a summary report for a class including student progress and scores' })
  async getClassSummary(
    @Param('id') classId: string,
    @CurrentUser() user: AuthUser,
  ) {
    try {
      const classIdNum = parseInt(classId, 10);
      const summary = await this.classSummaryService.generateClassSummary(classIdNum);
      
      if (!summary.class) {
        throw new NotFoundException('Class not found');
      }

      await this.accessAuditService.logStudentList(user, 'GET /classes/:id/summary', {
        classId: classIdNum,
        cycleId: summary.class.cycleId,
        recordCount: summary.class.classStudents.length,
      });

      return {
        success: true,
        data: summary,
      };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      throw new NotFoundException('Failed to generate class summary');
    }
  }

  @Get(':id/submission-status')
  @ApiOperation({ summary: 'Check whether a class has been submitted and its current submission state' })
  async getSubmissionStatus(
    @Param('id') classId: string,
    @CurrentUser() user: AuthUser,
  ) {
    try {
      const classIdNum = parseInt(classId, 10);
      const status = await this.classSummaryService.getSubmissionStatus(classIdNum);

      await this.accessAuditService.logStudentList(user, 'GET /classes/:id/submission-status', {
        classId: classIdNum,
        recordCount: status.blockedAssessments.length,
      });
      
      return {
        success: true,
        data: status,
      };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      throw new NotFoundException('Failed to check submission status');
    }
  }

  @Get(':id/needs-review')
  @Roles('COORDINATOR', 'ADMIN')
  @ApiOperation({ summary: 'List assessments in a cycle that have been flagged for review' })
  async getNeedsReviewAssessments(
    @Param('id') cycleId: string,
    @CurrentUser() user: AuthUser,
  ) {
    try {
      const cycleIdNum = parseInt(cycleId, 10);
      const needsReview = await this.classSummaryService.getNeedsReviewAssessments(cycleIdNum);

      await this.accessAuditService.logStudentList(user, 'GET /classes/:id/needs-review', {
        cycleId: cycleIdNum,
        recordCount: needsReview.length,
      });
      
      return {
        success: true,
        data: needsReview,
      };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      throw new NotFoundException('Failed to get needs review assessments');
    }
  }
}
