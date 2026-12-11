import { Controller, Get, Patch, Param, Body, Query, ParseIntPipe, BadRequestException } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { StudentsService } from './students.service';
import { CyclesService } from '../cycles/cycles.service';
import { AccessAuditService } from '../audit/access-audit.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser, AuthUser } from '../../common/decorators/current-user.decorator';
import { UpdateStudentDto, UpdateStudentEnrollmentDto } from './dto/update-student.dto';

@ApiTags('Students')
@ApiBearerAuth('access-token')
@Controller()
export class StudentsController {
  constructor(
    private readonly studentsService: StudentsService,
    private readonly cyclesService: CyclesService,
    private readonly accessAuditService: AccessAuditService,
  ) {}

  @Get('admin/students')
  @Roles('ADMIN')
  @ApiOperation({ summary: 'List students for a cycle with optional school filter' })
  @ApiQuery({ name: 'cycleId', required: false, description: 'Defaults to the active cycle if omitted' })
  @ApiQuery({ name: 'schoolId', required: false, description: 'Filter by school' })
  async getStudents(
    @CurrentUser() user: AuthUser,
    @Query('cycleId') cycleId?: string,
    @Query('schoolId') schoolId?: string,
  ) {
    let resolvedCycleId: number;
    if (cycleId) {
      resolvedCycleId = parseInt(cycleId, 10);
      if (isNaN(resolvedCycleId)) {
        throw new BadRequestException('cycleId must be a valid number');
      }
    } else {
      const activeCycle = await this.cyclesService.getActiveCycle();
      if (!activeCycle) {
        throw new BadRequestException('No active cycle found. Please provide a cycleId.');
      }
      resolvedCycleId = activeCycle.id;
    }

    const filterSchoolId = schoolId ? parseInt(schoolId, 10) : undefined;
    const students = await this.studentsService.getStudentsByCycle(resolvedCycleId, filterSchoolId);

    await this.accessAuditService.logStudentList(user, 'GET /admin/students', {
      cycleId: resolvedCycleId,
      recordCount: students.length,
      filters: { schoolId: filterSchoolId },
    });

    return students;
  }

  @Get('admin/students/:id')
  @Roles('ADMIN')
  @ApiOperation({ summary: 'Get student details including enrollments and edit history' })
  async getStudent(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    const student = await this.studentsService.getStudent(id);

    await this.accessAuditService.logStudentView(user, 'GET /admin/students/:id', id);

    return student;
  }

  @Patch('admin/students/:id')
  @Roles('ADMIN')
  @ApiOperation({ summary: 'Update student fields (manual correction)' })
  async updateStudent(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateStudentDto,
    @CurrentUser() user: AuthUser,
  ) {
    const student = await this.studentsService.updateStudent(id, dto, user.id);

    // PATCH returns the full record, so it counts as a view even if nothing changed
    await this.accessAuditService.logStudentView(user, 'PATCH /admin/students/:id', id);

    return student;
  }

  @Patch('admin/students/:id/enrollment')
  @Roles('ADMIN')
  @ApiOperation({ summary: 'Update student class enrollments (add/remove)' })
  async updateStudentEnrollment(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateStudentEnrollmentDto,
    @CurrentUser() user: AuthUser,
  ) {
    const student = await this.studentsService.updateStudentEnrollment(id, dto, user.id);

    // PATCH returns the full record, so it counts as a view even if nothing changed
    await this.accessAuditService.logStudentView(user, 'PATCH /admin/students/:id/enrollment', id);

    return student;
  }

  @Get('admin/students/:id/edit-history')
  @Roles('ADMIN')
  @ApiOperation({ summary: 'Get manual edit audit history for a student' })
  async getStudentEditHistory(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
  ) {
    const history = await this.studentsService.getStudentEditHistory(id);

    await this.accessAuditService.logStudentView(user, 'GET /admin/students/:id/edit-history', id);

    return history;
  }
}
