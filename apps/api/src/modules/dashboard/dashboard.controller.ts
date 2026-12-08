import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { DashboardService } from './dashboard.service';
import { AccessAuditService } from '../audit/access-audit.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser, AuthUser } from '../../common/decorators/current-user.decorator';

@ApiTags('Dashboard')
@ApiBearerAuth('access-token')
@Controller('admin/dashboard')
export class DashboardController {
  constructor(
    private readonly dashboardService: DashboardService,
    private readonly accessAuditService: AccessAuditService,
  ) {}

  @Get('stats')
  @Roles('ADMIN', 'COORDINATOR')
  @ApiOperation({ summary: 'System-wide admin dashboard: overall progress, school completion rates, evaluator workload, and recent activity' })
  async getStats(@CurrentUser() user: AuthUser) {
    const stats = await this.dashboardService.getAdminDashboardStats();
    const firstActivity = stats.recentActivity[0];

    // Recent activity is the only part of the response that lists students
    await this.accessAuditService.logStudentList(user, 'GET /admin/dashboard/stats', {
      recordCount: stats.recentActivity.length,
      cycleSource: firstActivity ? { assessmentId: firstActivity.id } : undefined,
    });

    return stats;
  }

  @Get('verification')
  @Roles('ADMIN', 'COORDINATOR')
  @ApiOperation({ summary: 'Assessment verification view with full filtering across the system' })
  @ApiQuery({ name: 'schoolId', required: false, description: 'Filter by school' })
  @ApiQuery({ name: 'classId', required: false, description: 'Filter by class' })
  @ApiQuery({ name: 'evaluatorId', required: false, description: 'Filter by evaluator' })
  @ApiQuery({ name: 'reEval', required: false, description: 'Filter by re-evaluation status' })
  @ApiQuery({ name: 'status', required: false, description: 'Filter by assessment status' })
  @ApiQuery({ name: 'programId', required: false, description: 'Filter by program' })
  async getVerification(
    @CurrentUser() user: AuthUser,
    @Query('schoolId') schoolId?: string,
    @Query('classId') classId?: string,
    @Query('evaluatorId') evaluatorId?: string,
    @Query('reEval') reEval?: string,
    @Query('status') status?: string,
    @Query('programId') programId?: string,
  ) {
    const filters = {
      schoolId: schoolId ? parseInt(schoolId, 10) : undefined,
      classId: classId ? parseInt(classId, 10) : undefined,
      evaluatorId: evaluatorId ? parseInt(evaluatorId, 10) : undefined,
      programId: programId ? parseInt(programId, 10) : undefined,
    };
    const verification = await this.dashboardService.getVerificationData({
      ...filters,
      reEval,
      status,
    });
    const firstRow = verification.assessments[0];

    await this.accessAuditService.logStudentList(user, 'GET /admin/dashboard/verification', {
      recordCount: verification.assessments.length,
      cycleSource: firstRow ? { studentId: firstRow.studentId } : undefined,
      filters,
    });

    return verification;
  }
}
