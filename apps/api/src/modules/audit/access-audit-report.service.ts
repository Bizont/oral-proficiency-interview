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

/** Roles that can open each search screen, as set on the route that loads its rows. */
const SEARCH_SCREEN_ROLES: Record<StudentSearchScreen, readonly string[]> = {
  STUDENT_MANAGEMENT: ['ADMIN'],
  DATA_VERIFICATION: ['ADMIN', 'COORDINATOR'],
  MY_ASSIGNMENTS: ['EVALUATOR', 'COORDINATOR', 'ADMIN'],
  CLASS_VIEW: ['EVALUATOR', 'COORDINATOR', 'ADMIN'],
  CLASS_STUDENTS: ['EVALUATOR', 'COORDINATOR', 'ADMIN'],
  CLASS_SUMMARY: ['EVALUATOR', 'COORDINATOR', 'ADMIN'],
};

/** Search screens that show the students of a single class. */
const CLASS_SEARCH_SCREENS: readonly StudentSearchScreen[] = [
  'CLASS_VIEW',
  'CLASS_STUDENTS',
  'CLASS_SUMMARY',
];

/** Class screens whose rows an evaluator only obtains for an assigned class. */
const ASSIGNED_CLASS_SCREENS: readonly StudentSearchScreen[] = ['CLASS_VIEW', 'CLASS_STUDENTS'];

/** Roles that reach every class without an assignment. */
const FULL_ACCESS_ROLES: readonly string[] = ['COORDINATOR', 'ADMIN'];

const ASSESSMENT_FORM_SCREEN = 'ASSESSMENT_FORM';
const CLASS_SUMMARY_SCREEN = 'CLASS_SUMMARY';

/**
 * Stores the access audit entries of events reported by the web client. The actor
 * is the authenticated user, and the assessment, student and cycle of an entry are
 * read from the reported recording or class: the report is not trusted for them.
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
   * A playback or a download started in the web client. The user must be allowed
   * to obtain the recording: a refusal is a denied access, not a playback.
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
   * A search over the rows loaded in a table of students. The entry keeps how many
   * rows matched and how many were loaded, never the text of the search. The user
   * must be allowed to load the rows of the screen: a refusal is a denied access.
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

  /** A CSV export or a print started from the class summary screen. */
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
   * Cycle of the class of a search. On the screens that list the classes assigned
   * to an evaluator, a user without full access must be assigned to the class.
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

  /** Cycle of a reported class. The class has to exist. */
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

  /** Each action takes its own fields. A report that carries any other is rejected. */
  private assertOnlyFields(event: AccessEventDto, allowed: readonly EventField[]): void {
    const unexpected = EVENT_FIELDS.find(
      (field) => !allowed.includes(field) && event[field] !== undefined && event[field] !== null,
    );

    if (unexpected) {
      throw new BadRequestException(`${unexpected} is not allowed for ${event.action}`);
    }
  }
}
