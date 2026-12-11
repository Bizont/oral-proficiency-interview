import {
    Controller,
    Get,
    Post,
    Param,
    Query,
    Body,
    ParseIntPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { EvaluatorService } from './evaluator.service';
import { AccessAuditService } from '../audit/access-audit.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';

const AUTOMATIC_REFRESH = 'auto';

@ApiTags('Evaluator')
@ApiBearerAuth('access-token')
@Controller('evaluator')
export class EvaluatorController {
    constructor(
        private readonly evaluatorService: EvaluatorService,
        private readonly accessAuditService: AccessAuditService,
    ) { }

    @Get('dashboard')
    @Roles('EVALUATOR', 'COORDINATOR', 'ADMIN')
    @ApiOperation({ summary: "Personal evaluator dashboard: own progress stats, assigned schools, and next students to assess" })
    @ApiQuery({
        name: 'refresh',
        required: false,
        description: "'auto' when the client refreshes the data without a user action",
    })
    async getDashboard(
        @CurrentUser() user: { id: number },
        @Query('refresh') refresh?: string,
    ) {
        const dashboard = await this.evaluatorService.getDashboard(user.id);

        await this.accessAuditService.logStudentList(user, 'GET /evaluator/dashboard', {
            cycleId: dashboard.cycle.id,
            recordCount: dashboard.nextStudents.length + dashboard.recentAssessments.length,
            automatic: refresh === AUTOMATIC_REFRESH,
        });

        return dashboard;
    }

    @Get('assignments')
    @Roles('EVALUATOR', 'COORDINATOR', 'ADMIN')
    @ApiOperation({ summary: 'All student assignments grouped by school for the logged-in evaluator' })
    @ApiQuery({ name: 'schoolId', required: false, description: 'Filter by school' })
    async getAssignments(
        @CurrentUser() user: { id: number },
        @Query('schoolId') schoolId?: string,
    ) {
        const filterSchoolId = schoolId ? parseInt(schoolId, 10) : undefined;
        const assignments = await this.evaluatorService.getAssignments(user.id, filterSchoolId);

        // stats.totalStudents is the number of student rows in the response
        await this.accessAuditService.logStudentList(user, 'GET /evaluator/assignments', {
            cycleId: assignments.cycle.id,
            recordCount: assignments.stats.totalStudents,
            filters: { schoolId: filterSchoolId },
        });

        return assignments;
    }

    @Get('class-view')
    @Roles('EVALUATOR', 'COORDINATOR', 'ADMIN')
    @ApiOperation({ summary: 'Class-level view with student assessment statuses; coordinators/admins see all classes with pagination' })
    @ApiQuery({ name: 'schoolId', required: false, description: 'Filter by school' })
    @ApiQuery({ name: 'classId', required: false, description: 'Filter by class' })
    @ApiQuery({ name: 'page', required: false, description: 'Page number (default: 1)' })
    @ApiQuery({ name: 'pageSize', required: false, description: 'Items per page (default: 25)' })
    async getClassView(
        @CurrentUser() user: { id: number; roles: string[] },
        @Query('schoolId') schoolId?: string,
        @Query('classId') classId?: string,
        @Query('page') page?: string,
        @Query('pageSize') pageSize?: string,
    ) {
        const isCoordinatorOrAdmin = user.roles.includes('COORDINATOR') || user.roles.includes('ADMIN');
        const filterSchoolId = schoolId ? parseInt(schoolId, 10) : undefined;
        const filterClassId = classId ? parseInt(classId, 10) : undefined;
        
        if (isCoordinatorOrAdmin) {
            const classView = await this.evaluatorService.getClassViewAll(
                filterSchoolId,
                filterClassId,
                page ? parseInt(page, 10) : 1,
                pageSize ? parseInt(pageSize, 10) : 25,
            );

            await this.accessAuditService.logStudentList(user, 'GET /evaluator/class-view', {
                cycleId: classView.cycle.id,
                recordCount: this.countClassViewStudents(classView.classes),
                filters: {
                    schoolId: filterSchoolId,
                    classId: filterClassId,
                    page: classView.pagination.currentPage,
                    pageSize: classView.pagination.pageSize,
                },
            });

            return classView;
        }
        
        const classView = await this.evaluatorService.getClassView(
            user.id,
            filterSchoolId,
            filterClassId,
        );

        await this.accessAuditService.logStudentList(user, 'GET /evaluator/class-view', {
            cycleId: classView.cycle.id,
            recordCount: this.countClassViewStudents(classView.classes),
            filters: { schoolId: filterSchoolId, classId: filterClassId },
        });

        return classView;
    }

    @Get('classes/:classId/notes')
    @Roles('EVALUATOR', 'COORDINATOR', 'ADMIN')
    @ApiOperation({ summary: 'Get notes/comments for a class' })
    async getClassNotes(
        @Param('classId', ParseIntPipe) classId: number,
        @CurrentUser() user: { id: number; roles: string[] },
    ) {
        return this.evaluatorService.getClassNotes(classId, user.id, user.roles);
    }

    @Post('classes/:classId/notes')
    @Roles('EVALUATOR', 'COORDINATOR', 'ADMIN')
    @ApiOperation({ summary: 'Add a note/comment to a class' })
    async saveClassNotes(
        @Param('classId', ParseIntPipe) classId: number,
        @CurrentUser() user: { id: number; roles: string[] },
        @Body('note') note: string,
    ) {
        return this.evaluatorService.saveClassNotes(classId, user.id, user.roles, note);
    }

    @Get('classes')
    @Roles('EVALUATOR', 'COORDINATOR', 'ADMIN')
    @ApiOperation({ summary: 'List classes assigned to the logged-in evaluator with progress summary' })
    async getAssignedClasses(@CurrentUser() user: { id: number }) {
        return this.evaluatorService.getAssignedClasses(user.id);
    }

    @Get('classes/:classId/students')
    @Roles('EVALUATOR', 'COORDINATOR', 'ADMIN')
    @ApiOperation({ summary: 'List students in a class with their assessment status and scores' })
    @ApiQuery({
        name: 'refresh',
        required: false,
        description: "'auto' when the client refreshes the data without a user action",
    })
    async getClassStudents(
        @Param('classId', ParseIntPipe) classId: number,
        @CurrentUser() user: { id: number; roles: string[] },
        @Query('refresh') refresh?: string,
    ) {
        const classStudents = await this.evaluatorService.getClassStudents(
            classId,
            user.id,
            user.roles,
        );

        await this.accessAuditService.logStudentList(
            user,
            'GET /evaluator/classes/:classId/students',
            {
                classId,
                recordCount: classStudents.students.length,
                automatic: refresh === AUTOMATIC_REFRESH,
            },
        );

        return classStudents;
    }

    private countClassViewStudents(classes: { students: unknown[] }[]): number {
        return classes.reduce((total, classDetail) => total + classDetail.students.length, 0);
    }
}
