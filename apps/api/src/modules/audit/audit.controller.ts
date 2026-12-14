import {
    BadRequestException,
    Controller,
    Get,
    Param,
    Query,
    ParseIntPipe,
    StreamableFile,
} from '@nestjs/common';
import { Readable } from 'stream';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiQuery, ApiOkResponse, ApiParam } from '@nestjs/swagger';
import { AuditService, AuditAction } from './audit.service';
import { AccessAuditService } from './access-audit.service';
import { AccessAuditQueryService, MAX_COMBINED_ENTRIES, MAX_PAGE_SIZE } from './access-audit-query.service';
import {
    ACCESS_AUDIT_SOURCE,
    AUDIT_LOG_SOURCES,
    CombinedAuditLogListing,
    AuditLogQuery,
    AuditLogSource,
    COMBINED_AUDIT_SOURCE,
} from './access-audit.types';
import { Roles } from '../../common/decorators/roles.decorator';
import { Scopes } from '../../common/decorators/scopes.decorator';
import { CurrentUser, AuthUser } from '../../common/decorators/current-user.decorator';

@ApiTags('Audit')
@ApiBearerAuth('access-token')
@Controller('audit')
export class AuditController {
    constructor(
        private readonly auditService: AuditService,
        private readonly accessAuditService: AccessAuditService,
        private readonly accessAuditQueryService: AccessAuditQueryService,
    ) { }

    /**
     * GET /audit/assessments/:id
     * Get the audit timeline for a specific assessment.
     * Accessible by EVALUATOR (own assessments), COORDINATOR, ADMIN.
     */
    @Get('assessments/:id')
    @Scopes('audit:read')
    @Roles('EVALUATOR', 'COORDINATOR', 'ADMIN')
    @ApiOperation({ summary: 'Get the full change history timeline for a specific assessment' })
    @ApiParam({ name: 'id', type: 'integer', description: 'Assessment ID', example: 42 })
    @ApiOkResponse({
        description: 'Assessment audit timeline',
        schema: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    id: { type: 'integer', example: 101 },
                    assessmentId: { type: 'integer', example: 42 },
                    action: { type: 'string', example: 'ASSESSMENT_COMPLETE' },
                    fieldName: { type: 'string', nullable: true, example: 'status' },
                    oldValue: { type: 'string', nullable: true, example: 'IN_PROGRESS' },
                    newValue: { type: 'string', nullable: true, example: 'COMPLETED' },
                    changedAt: { type: 'string', format: 'date-time', example: '2026-04-10T14:22:00.000Z' },
                    changer: {
                        type: 'object',
                        nullable: true,
                        properties: {
                            id: { type: 'integer', example: 7 },
                            firstName: { type: 'string', example: 'Marie' },
                            lastName: { type: 'string', example: 'Dupont' },
                            email: { type: 'string', example: 'marie.dupont@test.com' },
                        },
                    },
                },
            },
        },
    })
    async getAssessmentTimeline(
        @Param('id', ParseIntPipe) assessmentId: number,
        @CurrentUser() user: AuthUser,
    ) {
        const timeline = await this.auditService.getAssessmentAuditLogs(assessmentId);

        await this.accessAuditService.logAssessmentView(
            user,
            'GET /audit/assessments/:id',
            assessmentId,
        );

        return timeline;
    }

    /**
     * GET /audit/logs
     * Get paginated, filtered audit logs (admin view).
     * Supports filters: assessmentId, action, changedBy, dateFrom, dateTo, page, limit.
     * source=ACCESS returns the access audit entries instead, with the same filters
     * and paging plus studentId.
     * source=ALL returns the assessment changes and the access audit entries together,
     * newest first, in pages of up to 100000 entries.
     */
    @Get('logs')
    @Scopes('audit:read')
    @Roles('ADMIN')
    @ApiOperation({ summary: 'Query paginated audit logs with filters (by assessment, action type, user, date range)' })
    @ApiQuery({ name: 'assessmentId', required: false, type: 'integer', description: 'Filter by assessment ID', example: 42 })
    @ApiQuery({
        name: 'action', required: false, type: 'string', description: 'Filter by action type',
        enum: [
            'ASSIGNMENT_CREATE', 'ASSIGNMENT_DELETE',
            'ASSESSMENT_START', 'ASSESSMENT_COMPLETE', 'ASSESSMENT_REOPEN', 'ASSESSMENT_UPDATE',
            'ASSESSMENT_MARK_ABSENT', 'ASSESSMENT_RESET_ABSENT', 'ASSESSMENT_AUDIO_UPLOADED',
            'CLASS_SUBMITTED', 'ASSESSMENT_LOCKED', 'ASSESSMENT_FLAGGED_FOR_REVIEW',
            'ASSESSMENT_RE_EVALUATE', 'SCORE_CHANGE', 'REVIEW_RESOLVED',
        ],
    })
    @ApiQuery({ name: 'changedBy', required: false, type: 'integer', description: 'Filter by user ID who made the change', example: 7 })
    @ApiQuery({ name: 'dateFrom', required: false, type: 'string', description: 'Filter from date (ISO string)', example: '2026-04-01T00:00:00.000Z' })
    @ApiQuery({ name: 'dateTo', required: false, type: 'string', description: 'Filter to date (ISO string)', example: '2026-04-30T23:59:59.000Z' })
    @ApiQuery({ name: 'page', required: false, type: 'integer', description: 'Page number (default: 1)', example: 1 })
    @ApiQuery({ name: 'limit', required: false, type: 'integer', description: 'Items per page (default: 25)', example: 25 })
    @ApiQuery({ name: 'studentId', required: false, type: 'integer', description: 'Filter by student ID. Applies with source only.', example: 120 })
    @ApiQuery({
        name: 'source', required: false, enum: AUDIT_LOG_SOURCES,
        description: `ACCESS: access audit entries instead of assessment changes; action takes an access audit action and limit goes up to ${MAX_PAGE_SIZE}. ALL: both together, newest first; limit defaults to ${MAX_COMBINED_ENTRIES}, its maximum, and meta.totalPages tells how many pages match.`,
    })
    @ApiOkResponse({
        description: 'Paginated audit logs with metadata',
        schema: {
            type: 'object',
            properties: {
                data: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'integer', example: 101 },
                            assessmentId: { type: 'integer', example: 42 },
                            action: { type: 'string', example: 'SCORE_CHANGE' },
                            fieldName: { type: 'string', nullable: true, example: 'opiLevelId' },
                            oldValue: { type: 'string', nullable: true, example: '3' },
                            newValue: { type: 'string', nullable: true, example: '4' },
                            changedAt: { type: 'string', format: 'date-time', example: '2026-04-10T14:22:00.000Z' },
                            changer: {
                                type: 'object',
                                properties: {
                                    id: { type: 'integer', example: 7 },
                                    firstName: { type: 'string', example: 'Marie' },
                                    lastName: { type: 'string', example: 'Dupont' },
                                    email: { type: 'string', example: 'marie.dupont@test.com' },
                                },
                            },
                            assessment: {
                                type: 'object',
                                properties: {
                                    id: { type: 'integer', example: 42 },
                                    status: { type: 'string', example: 'COMPLETED' },
                                    student: {
                                        type: 'object',
                                        properties: {
                                            id: { type: 'integer', example: 120 },
                                            firstName: { type: 'string', example: 'Khaleesi' },
                                            lastName: { type: 'string', example: 'Manning' },
                                            studentNumber: { type: 'string', example: '1279128' },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                meta: {
                    type: 'object',
                    properties: {
                        total: { type: 'integer', example: 156 },
                        page: { type: 'integer', example: 1 },
                        limit: { type: 'integer', example: 25 },
                        totalPages: { type: 'integer', example: 7 },
                    },
                },
            },
        },
    })
    async getAuditLogs(
        @CurrentUser() user: AuthUser,
        @Query('assessmentId') assessmentId?: string,
        @Query('action') action?: string,
        @Query('changedBy') changedBy?: string,
        @Query('dateFrom') dateFrom?: string,
        @Query('dateTo') dateTo?: string,
        @Query('page') page?: string,
        @Query('limit') limit?: string,
        @Query('source') source?: string,
        @Query('studentId') studentId?: string,
    ) {
        if (source && !AUDIT_LOG_SOURCES.includes(source as AuditLogSource)) {
            throw new BadRequestException(`source must be ${AUDIT_LOG_SOURCES.join(' or ')}`);
        }
        if (studentId && !source) {
            throw new BadRequestException('studentId applies with source only');
        }

        const selectedSource = (source || undefined) as AuditLogSource | undefined;
        // parseInt accepts values like "12abc". With source they become NaN,
        // so the query service rejects them.
        const toInteger = (value: string) =>
            selectedSource && !/^\d+$/.test(value) ? NaN : parseInt(value, 10);
        const query = {
            assessmentId: assessmentId ? toInteger(assessmentId) : undefined,
            studentId: studentId ? toInteger(studentId) : undefined,
            action: action || undefined,
            changedBy: changedBy ? toInteger(changedBy) : undefined,
            dateFrom: dateFrom ? new Date(dateFrom) : undefined,
            dateTo: dateTo ? new Date(dateTo) : undefined,
            page: page ? toInteger(page) : undefined,
            limit: limit ? toInteger(limit) : undefined,
        };
        const logs = await this.readAuditLogs(selectedSource, query);

        await this.accessAuditService.logAuditLogRead(user, 'GET /audit/logs', {
            recordCount: 'data' in logs ? logs.data.length : logs.recordCount,
            total: logs.meta.total,
            source: selectedSource,
            query,
        });

        return 'data' in logs ? logs : this.toJsonResponse(logs);
    }

    private readAuditLogs(source: AuditLogSource | undefined, query: AuditLogQuery) {
        switch (source) {
            case COMBINED_AUDIT_SOURCE:
                return this.accessAuditQueryService.findCombinedEntries(query);
            case ACCESS_AUDIT_SOURCE:
                return this.accessAuditQueryService.findEntries(query);
            case undefined:
                return this.auditService.getFilteredAuditLogs({ ...query, action: query.action as AuditAction });
        }
    }

    /** Write a page of the combined listing as the JSON body { data, meta }, one batch at a time. */
    private toJsonResponse(listing: CombinedAuditLogListing): StreamableFile {
        async function* writeJson() {
            let isOpen = false;
            for await (const batch of listing.batches) {
                yield (isOpen ? ',' : '{"data":[') + batch.map((item) => JSON.stringify(item)).join(',');
                isOpen = true;
            }
            yield `${isOpen ? '' : '{"data":['}],"meta":${JSON.stringify(listing.meta)}}`;
        }

        return new StreamableFile(Readable.from(writeJson(), { objectMode: false }), {
            type: 'application/json; charset=utf-8',
        });
    }

    /**
     * GET /audit/actions
     * Get distinct action types for filter dropdowns.
     */
    @Get('actions')
    @Scopes('audit:read')
    @Roles('ADMIN', 'COORDINATOR')
    @ApiOperation({ summary: 'Get the list of distinct audit action types (for filter dropdowns)' })
    @ApiOkResponse({
        description: 'Array of action type strings',
        schema: {
            type: 'array',
            items: { type: 'string' },
            example: ['ASSESSMENT_COMPLETE', 'ASSESSMENT_START', 'SCORE_CHANGE', 'ASSESSMENT_RE_EVALUATE'],
        },
    })
    async getDistinctActions() {
        return this.auditService.getDistinctActions();
    }

    /**
     * GET /audit/system
     * Full system audit history: purges, manual edits, and ingestion logs.
     */
    @Get('system')
    @Scopes('audit:read')
    @Roles('ADMIN')
    @ApiOperation({ summary: 'Get the full system audit history (purges, manual edits, ingestion) sorted by date' })
    @ApiOkResponse({
        description: 'Unified audit history from system events, manual edits, and ingestion logs',
        schema: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    source: { type: 'string', enum: ['SYSTEM', 'MANUAL_EDIT', 'INGESTION'], example: 'SYSTEM' },
                    id: { type: 'integer', example: 1 },
                    action: { type: 'string', example: 'CYCLE_RESET' },
                    date: { type: 'string', format: 'date-time', example: '2026-04-05T10:00:00.000Z' },
                    user: {
                        type: 'object',
                        nullable: true,
                        properties: {
                            id: { type: 'integer', example: 1 },
                            firstName: { type: 'string', example: 'Admin' },
                            lastName: { type: 'string', example: 'User' },
                            email: { type: 'string', example: 'admin@test.com' },
                        },
                    },
                    details: {
                        type: 'object',
                        description: 'Shape varies by source type',
                        example: {
                            cycleId: 2,
                            cycleName: 'Assessment Cycle 2025',
                            cycleYear: 2025,
                            purgedAssessments: 320,
                            purgedStudents: 310,
                            purgedAudioFiles: 280,
                        },
                    },
                },
            },
        },
    })
    async getSystemAuditHistory(@CurrentUser() user: AuthUser) {
        const history = await this.auditService.getSystemAuditHistory();

        await this.accessAuditService.logAuditLogRead(user, 'GET /audit/system', {
            recordCount: history.length,
        });

        return history;
    }
}
