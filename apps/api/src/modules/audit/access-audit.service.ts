import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AccessAuditLog, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ACCESS_AUDIT_ACTIONS,
  ACCESS_AUDIT_SOURCE,
  MAX_ID,
  AccessAuditAction,
  AccessAuditActorType,
  AccessAuditDetails,
  AccessAuditEntry,
  AccessAuditPrincipal,
  AuditLogRead,
  ReportExport,
  StudentListAccess,
} from './access-audit.types';

const DETAILS_MAX_LENGTH = 1000;
const ACTION_NAME = /^[A-Z][A-Z_]{0,49}$/;
const UNIQUE_CONSTRAINT_VIOLATION = 'P2002';

// Fields compared to tell a retried report from an event id reused for another access
const REPORT_IDENTITY_FIELDS = [
  'action',
  'actorType',
  'actorUserId',
  'actorSubject',
  'studentId',
  'assessmentId',
  'classId',
  'recordingId',
  'context',
  'recordCount',
] as const;

type ReportIdentity = Pick<AccessAuditLog, (typeof REPORT_IDENTITY_FIELDS)[number]>;

interface AccessAuditActor {
  actorType: AccessAuditActorType;
  actorUserId: number | null;
  actorSubject: string | null;
}

@Injectable()
export class AccessAuditService {
  private readonly logger = new Logger(AccessAuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Write an access audit entry. Callers await it before returning the data:
   * if the entry cannot be stored, the request fails with 503.
   */
  async logAccess(entry: AccessAuditEntry): Promise<void> {
    const report = entry.origin === 'BROWSER' ? entry : null;
    const data = {
      action: entry.action,
      origin: entry.origin ?? 'SERVER',
      ...this.resolveActor(entry.principal),
      studentId: this.toIdColumn(entry.studentId),
      assessmentId: this.toIdColumn(entry.assessmentId),
      classId: this.toIdColumn(entry.classId),
      recordingId: this.toIdColumn(entry.recordingId),
      cycleId: this.toIdColumn(entry.cycleId),
      context: entry.context,
      recordCount: entry.recordCount ?? null,
    };

    try {
      await this.prisma.accessAuditLog.create({
        data: {
          ...data,
          eventId: report?.eventId,
          details: this.serializeDetails(entry.details),
          clientOccurredAt: report?.clientOccurredAt ?? null,
        },
      });
    } catch (error) {
      const stored = report ? await this.findStoredReport(report.eventId, error) : null;
      if (!stored) {
        throw this.unavailable(entry.action, entry.context, error);
      }

      // A retried report is already stored; an event id reused for another access is a conflict
      if (REPORT_IDENTITY_FIELDS.some((field) => stored[field] !== data[field])) {
        throw new ConflictException({
          statusCode: 409,
          message: 'The event id is already used by a different event.',
          error: 'EVENT_ID_CONFLICT',
        });
      }
    }
  }

  /** Log a view of a student record. */
  async logStudentView(
    principal: AccessAuditPrincipal,
    context: string,
    studentId: number,
  ): Promise<void> {
    const action = 'ACCESS_STUDENT_VIEW';
    const cycleId = await this.findCycleId(action, context, { studentId });

    await this.logAccess({ action, principal, context, studentId, cycleId });
  }

  /** Log a view of an assessment or of data that belongs to it. */
  async logAssessmentView(
    principal: AccessAuditPrincipal,
    context: string,
    assessmentId: number,
  ): Promise<void> {
    const action = 'ACCESS_ASSESSMENT_VIEW';
    const assessment = await this.lookUp(action, context, () =>
      this.prisma.assessment.findUnique({
        where: { id: assessmentId },
        select: { studentId: true, cycleId: true },
      }),
    );

    await this.logAccess({
      action,
      principal,
      context,
      assessmentId,
      studentId: assessment?.studentId,
      cycleId: assessment?.cycleId,
    });
  }

  /**
   * Log a student list: one entry per request with the row count,
   * not one entry per student.
   */
  async logStudentList(
    principal: AccessAuditPrincipal,
    context: string,
    list: StudentListAccess,
  ): Promise<void> {
    const action = 'ACCESS_STUDENT_LIST';
    const cycleId =
      list.cycleId === undefined
        ? await this.findCycleId(action, context, { classId: list.classId, ...list.cycleSource })
        : await this.confirmCycleId(action, context, list.cycleId, list.recordCount);

    await this.logAccess({
      action,
      principal,
      context,
      classId: list.classId,
      cycleId,
      recordCount: list.recordCount,
      details: this.describeList(list),
    });
  }

  /**
   * Log that a recording file was served. Only the recording id is stored,
   * not the storage key or the file name.
   */
  async logRecordingFileServed(
    principal: AccessAuditPrincipal,
    context: string,
    assessmentId: number,
    storageKey: string,
  ): Promise<void> {
    const action = 'ACCESS_RECORDING_FILE_SERVED';
    const assessment = await this.lookUp(action, context, () =>
      this.prisma.assessment.findUnique({
        where: { id: assessmentId },
        select: {
          studentId: true,
          cycleId: true,
          audioRecordings: { where: { storageKey }, select: { id: true } },
        },
      }),
    );

    await this.logAccess({
      action,
      principal,
      context,
      recordingId: assessment?.audioRecordings[0]?.id,
      assessmentId,
      studentId: assessment?.studentId,
      cycleId: assessment?.cycleId,
    });
  }

  /** Log a report export with its format and row count. The rows are not stored. */
  async logReportExport(
    principal: AccessAuditPrincipal,
    context: string,
    report: ReportExport,
  ): Promise<void> {
    await this.logAccess({
      action: report.action,
      principal,
      context,
      cycleId: report.cycleId,
      recordCount: report.recordCount,
      details: { format: report.format, ...this.describeFilters(report.filters) },
    });
  }

  /**
   * Log a read of the audit logs. These entries have no cycle,
   * so the cycle purge does not delete them.
   */
  async logAuditLogRead(
    principal: AccessAuditPrincipal,
    context: string,
    read: AuditLogRead,
  ): Promise<void> {
    await this.logAccess({
      action: 'EXPORT_AUDIT_LOG',
      principal,
      context,
      assessmentId: read.query?.assessmentId,
      studentId: read.query?.studentId,
      recordCount: read.recordCount,
      details: this.describeAuditLogRead(read),
    });
  }

  /**
   * Run a lookup an entry depends on. HTTP exceptions are rethrown as they are;
   * any other failure becomes a 503, like a failed write.
   */
  async lookUp<T>(action: AccessAuditAction, context: string, query: () => Promise<T>): Promise<T> {
    try {
      return await query();
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw this.unavailable(action, context, error);
    }
  }

  /** Return null for an id that is not a positive integer in the INT range. */
  private toIdColumn(id?: number): number | null {
    return id !== undefined && Number.isInteger(id) && id > 0 && id <= MAX_ID ? id : null;
  }

  /** Map the request principal to the stored actor. A token with no user is stored by its subject. */
  private resolveActor(principal: AccessAuditPrincipal): AccessAuditActor {
    if (typeof principal.id === 'number') {
      return { actorType: 'USER', actorUserId: principal.id, actorSubject: null };
    }

    const actorSubject = principal.externalAuthId || null;
    if (principal.gty === 'client-credentials') {
      return { actorType: 'CLIENT', actorUserId: null, actorSubject };
    }

    return { actorType: actorSubject ? 'EXTERNAL' : 'UNKNOWN', actorUserId: null, actorSubject };
  }

  /** Get the cycle from the record the entry refers to. With no matching record the entry has none. */
  private async findCycleId(
    action: AccessAuditAction,
    context: string,
    source: { classId?: number; studentId?: number; assessmentId?: number },
  ): Promise<number | undefined> {
    const select = { cycleId: true };
    const record = await this.lookUp(action, context, async () => {
      if (source.classId !== undefined) {
        return this.prisma.class.findUnique({ where: { id: source.classId }, select });
      }
      if (source.studentId !== undefined) {
        return this.prisma.student.findUnique({ where: { id: source.studentId }, select });
      }
      if (source.assessmentId !== undefined) {
        return this.prisma.assessment.findUnique({ where: { id: source.assessmentId }, select });
      }
      return null;
    });

    return record?.cycleId;
  }

  /**
   * Check a cycle id sent by the caller. It is trusted when the list returned
   * rows; for an empty list it is stored only if the cycle exists.
   */
  private async confirmCycleId(
    action: AccessAuditAction,
    context: string,
    cycleId: number,
    recordCount: number,
  ): Promise<number | undefined> {
    if (recordCount > 0) {
      return cycleId;
    }

    const id = this.toIdColumn(cycleId);
    if (id === null) {
      return undefined;
    }

    const cycle = await this.lookUp(action, context, () =>
      this.prisma.assessmentCycle.findUnique({ where: { id }, select: { id: true } }),
    );

    return cycle?.id;
  }

  private describeList(list: StudentListAccess): AccessAuditDetails {
    const details = this.describeFilters(list.filters);

    if (list.automatic) {
      details.automatic = true;
    }

    return details;
  }

  /** Keep only the id filters the services apply: integers other than zero. */
  private describeFilters(filters: Record<string, number | undefined> = {}): AccessAuditDetails {
    const details: AccessAuditDetails = {};

    for (const [name, value] of Object.entries(filters)) {
      if (Number.isInteger(value) && value !== 0) {
        details[name] = value as number;
      }
    }

    return details;
  }

  /**
   * Build the details of an audit log read. The action filter is free text, so it
   * is stored only when it is a known action: an access audit action, or a name
   * that matched assessment changes. SQL Server ignores case and trailing spaces
   * when it compares, so the name pattern is checked too.
   */
  private describeAuditLogRead(read: AuditLogRead): AccessAuditDetails {
    const { action, changedBy, dateFrom, dateTo, page, limit } = read.query ?? {};
    const details: AccessAuditDetails = this.describeFilters({ changedBy, page, limit });
    const isAccessAction =
      read.source !== undefined && ACCESS_AUDIT_ACTIONS.includes(action as AccessAuditAction);
    // Any other action can only match assessment changes, if the read includes them
    const matchedChanges =
      !isAccessAction && read.source !== ACCESS_AUDIT_SOURCE && Boolean(read.total);
    const isKnownAction = isAccessAction || matchedChanges;

    if (read.source) {
      details.source = read.source;
    }
    if (typeof action === 'string' && ACTION_NAME.test(action) && isKnownAction) {
      details.action = action;
    }
    if (dateFrom && !Number.isNaN(dateFrom.getTime())) {
      details.dateFrom = dateFrom.toISOString();
    }
    if (dateTo && !Number.isNaN(dateTo.getTime())) {
      details.dateTo = dateTo.toISOString();
    }

    return details;
  }

  private serializeDetails(details?: AccessAuditDetails): string | null {
    if (!details || Object.keys(details).length === 0) {
      return null;
    }

    const serialized = JSON.stringify(details);
    if (serialized.length > DETAILS_MAX_LENGTH) {
      throw new RangeError('Access audit details exceed the column length');
    }

    return serialized;
  }

  /** Get the stored entry when the write failed on the unique event id. Null for any other failure. */
  private async findStoredReport(eventId: string, error: unknown): Promise<ReportIdentity | null> {
    const isUniqueViolation =
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === UNIQUE_CONSTRAINT_VIOLATION;
    if (!isUniqueViolation) {
      return null;
    }

    try {
      return await this.prisma.accessAuditLog.findUnique({ where: { eventId } });
    } catch {
      return null;
    }
  }

  private unavailable(
    action: AccessAuditAction,
    context: string,
    error: unknown,
  ): ServiceUnavailableException {
    this.logger.error(
      `Access audit entry not stored (${action}, ${context}): ${describeFailure(error)}`,
    );

    return new ServiceUnavailableException({
      statusCode: 503,
      message: 'The request could not be completed. Please try again.',
      error: 'AUDIT_LOG_UNAVAILABLE',
    });
  }
}

/** Error name and code only. Database messages can contain the rejected values. */
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'UnknownError';
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${error.name} ${code}` : error.name;
}
