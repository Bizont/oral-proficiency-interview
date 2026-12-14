import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { AudioService } from '../audio/audio.service';
import { AccessAuditService } from './access-audit.service';
import { StudentSearchScreen } from './access-audit.types';
import { AccessEventDto } from './dto/access-event.dto';

type EventField = 'recordingId' | 'classId' | 'screen' | 'recordCount' | 'loadedCount';

const EVENT_FIELDS: readonly EventField[] = [
  'recordingId',
  'classId',
  'screen',
  'recordCount',
  'loadedCount',
];

// Roles allowed on each search screen, the same as on the route that loads its rows
const SEARCH_SCREEN_ROLES: Record<StudentSearchScreen, readonly string[]> = {
  STUDENT_MANAGEMENT: ['ADMIN'],
  DATA_VERIFICATION: ['ADMIN', 'COORDINATOR'],
  MY_ASSIGNMENTS: ['EVALUATOR', 'COORDINATOR', 'ADMIN'],
  CLASS_VIEW: ['EVALUATOR', 'COORDINATOR', 'ADMIN'],
  CLASS_STUDENTS: ['EVALUATOR', 'COORDINATOR', 'ADMIN'],
  CLASS_SUMMARY: ['EVALUATOR', 'COORDINATOR', 'ADMIN'],
};

// Search screens that show the students of one class
const CLASS_SEARCH_SCREENS: readonly StudentSearchScreen[] = [
  'CLASS_VIEW',
  'CLASS_STUDENTS',
  'CLASS_SUMMARY',
];

// Class screens an evaluator can only open for an assigned class
const ASSIGNED_CLASS_SCREENS: readonly StudentSearchScreen[] = ['CLASS_VIEW', 'CLASS_STUDENTS'];

// Roles that can open any class
const FULL_ACCESS_ROLES: readonly string[] = ['COORDINATOR', 'ADMIN'];

const ASSESSMENT_FORM_SCREEN = 'ASSESSMENT_FORM';
const CLASS_SUMMARY_SCREEN = 'CLASS_SUMMARY';

/**
 * Stores the access events reported by the web client. The actor is the
 * authenticated user. The assessment, student and cycle are looked up from the
 * reported recording or class, never taken from the report.
 */
@Injectable()
export class AccessAuditReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accessAuditService: AccessAuditService,
    private readonly audioService: AudioService,
  ) {}

  async record(user: AuthUser, event: AccessEventDto): Promise<void> {
    switch (event.action) {
      case 'ACCESS_RECORDING_PLAY':
      case 'ACCESS_RECORDING_DOWNLOAD':
        return this.recordRecordingEvent(user, event);
      case 'ACCESS_STUDENT_SEARCH':
        return this.recordStudentSearch(user, event);
      case 'EXPORT_CLASS_SUMMARY_CSV':
      case 'EXPORT_CLASS_SUMMARY_PRINT':
        return this.recordClassSummaryExport(user, event);
    }
  }

  /**
   * Playback or download of a recording. If the user cannot access the recording
   * the lookup throws 403, which is logged as a denied access.
   */
  private async recordRecordingEvent(user: AuthUser, event: AccessEventDto): Promise<void> {
    this.assertOnlyFields(event, ['recordingId']);
    const recordingId = this.required(event, 'recordingId');
    const recording = await this.accessAuditService.lookUp(
      event.action,
      ASSESSMENT_FORM_SCREEN,
      () => this.audioService.getAccessibleRecording(recordingId, user.id, user.roles),
    );

    await this.accessAuditService.logAccess({
      ...this.describeReport(user, event),
      context: ASSESSMENT_FORM_SCREEN,
      recordingId: recording.id,
      assessmentId: recording.assessmentId,
      studentId: recording.studentId,
      cycleId: recording.cycleId,
    });
  }

  /**
   * Search in a table of students. The entry stores how many rows matched and how
   * many were loaded, never the search text. The user must be allowed to load the
   * rows of the screen.
   */
  private async recordStudentSearch(user: AuthUser, event: AccessEventDto): Promise<void> {
    this.assertOnlyFields(event, ['screen', 'classId', 'recordCount', 'loadedCount']);
    const screen = this.required(event, 'screen');
    const recordCount = this.required(event, 'recordCount');
    const loadedCount = this.required(event, 'loadedCount');
    const classId = event.classId ?? undefined;

    if (CLASS_SEARCH_SCREENS.includes(screen) !== (classId !== undefined)) {
      throw new BadRequestException(
        `classId is ${classId === undefined ? 'required' : 'not allowed'} for ${screen}`,
      );
    }
    if (recordCount > loadedCount) {
      throw new BadRequestException('recordCount cannot exceed loadedCount');
    }
    if (!this.hasAnyRole(user, SEARCH_SCREEN_ROLES[screen])) {
      throw new ForbiddenException('Insufficient permissions');
    }

    const cycleId =
      classId === undefined
        ? undefined
        : await this.accessAuditService.lookUp(event.action, screen, () =>
            this.findSearchedClassCycle(user, screen, classId),
          );

    await this.accessAuditService.logAccess({
      ...this.describeReport(user, event),
      context: screen,
      classId,
      cycleId,
      recordCount,
      details: { loadedCount },
    });
  }

  /** CSV export or print of the class summary. */
  private async recordClassSummaryExport(user: AuthUser, event: AccessEventDto): Promise<void> {
    const isCsv = event.action === 'EXPORT_CLASS_SUMMARY_CSV';
    this.assertOnlyFields(event, isCsv ? ['classId', 'recordCount'] : ['classId']);
    const classId = this.required(event, 'classId');
    const recordCount = isCsv ? this.required(event, 'recordCount') : undefined;
    const cycleId = await this.accessAuditService.lookUp(event.action, CLASS_SUMMARY_SCREEN, () =>
      this.findClassCycle(classId),
    );

    await this.accessAuditService.logAccess({
      ...this.describeReport(user, event),
      context: CLASS_SUMMARY_SCREEN,
      classId,
      cycleId,
      recordCount,
      details: isCsv ? { format: 'CSV' } : undefined,
    });
  }

  private describeReport(user: AuthUser, event: AccessEventDto) {
    return {
      origin: 'BROWSER' as const,
      eventId: event.eventId,
      clientOccurredAt: event.occurredAt ?? undefined,
      action: event.action,
      principal: user,
    };
  }

  /**
   * Get the cycle of the searched class. On the screens limited to assigned
   * classes, an evaluator must be assigned to the class.
   */
  private async findSearchedClassCycle(
    user: AuthUser,
    screen: StudentSearchScreen,
    classId: number,
  ): Promise<number> {
    if (!ASSIGNED_CLASS_SCREENS.includes(screen) || this.hasAnyRole(user, FULL_ACCESS_ROLES)) {
      return this.findClassCycle(classId);
    }

    const assignment = await this.prisma.evaluatorAssignment.findFirst({
      where: { classId, evaluatorId: user.id },
      select: { class: { select: { cycleId: true } } },
    });

    if (!assignment) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'You are not assigned to this class',
        error: 'NOT_ASSIGNED',
      });
    }

    return assignment.class.cycleId;
  }

  private hasAnyRole(user: AuthUser, roles: readonly string[]): boolean {
    return roles.some((role) => user.roles?.includes(role));
  }

  /** Get the cycle of a class. Throws 404 if the class does not exist. */
  private async findClassCycle(classId: number): Promise<number> {
    const reportedClass = await this.prisma.class.findUnique({
      where: { id: classId },
      select: { cycleId: true },
    });

    if (!reportedClass) {
      throw new NotFoundException('Class not found');
    }

    return reportedClass.cycleId;
  }

  private required<F extends EventField>(
    event: AccessEventDto,
    field: F,
  ): NonNullable<AccessEventDto[F]> {
    const value = event[field];
    if (value === undefined || value === null) {
      throw new BadRequestException(`${field} is required for ${event.action}`);
    }

    return value as NonNullable<AccessEventDto[F]>;
  }

  /** Reject fields that do not belong to the reported action. */
  private assertOnlyFields(event: AccessEventDto, allowed: readonly EventField[]): void {
    const unexpected = EVENT_FIELDS.find(
      (field) => !allowed.includes(field) && event[field] !== undefined && event[field] !== null,
    );

    if (unexpected) {
      throw new BadRequestException(`${unexpected} is not allowed for ${event.action}`);
    }
  }
}
