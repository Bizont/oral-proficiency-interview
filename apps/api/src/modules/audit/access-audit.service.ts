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
const ID_MAX = 2147483647;
const ACTION_NAME = /^[A-Z][A-Z_]{0,49}$/;
const UNIQUE_CONSTRAINT_VIOLATION = 'P2002';

/** Columns that must match for a repeated report to count as the same access. */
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
   * Stores one access audit entry and resolves once the database has accepted it.
   * Callers await this before returning protected data: when the entry cannot be
   * stored the request fails with 503 and nothing is delivered.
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

      // The same report sent again is already stored. An id reused for another access is refused.
      if (REPORT_IDENTITY_FIELDS.some((field) => stored[field] !== data[field])) {
        throw new ConflictException({
          statusCode: 409,
          message: 'The event id is already used by a different event.',
          error: 'EVENT_ID_CONFLICT',
        });
      }
    }
  }

  /** Records that one student record was delivered. */
  async logStudentView(
    principal: AccessAuditPrincipal,
    context: string,
    studentId: number,
  ): Promise<void> {
    const action = 'ACCESS_STUDENT_VIEW';
    const cycleId = await this.findCycleId(action, context, { studentId });

    await this.logAccess({ action, principal, context, studentId, cycleId });
  }

  /** Records that one assessment, or data attached to it, was delivered. */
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
   * Records that a list of students was delivered. One entry per request,
   * with the number of rows returned; no entry per student.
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
   * Records that the file of a recording was delivered. The entry identifies the
   * recording by its id; the storage key and the file name are not stored.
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

  /** Records that a report was delivered, with its format and row count. The rows are not stored. */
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
   * Records that audit log entries were delivered. These entries belong to no
   * cycle, so the cycle purge keeps them.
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
      recordCount: read.recordCount,
      details: this.describeAuditLogRead(read),
    });
  }

  /**
   * Runs a query an entry depends on. A failure blocks the request like a failed
   * write; an HTTP error raised by the query is answered as it is.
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

  /**
   * An identifier can reach an entry straight from the request. One that is not a
   * positive integer within the range of its column belongs to no record and is left out.
   */
  private toIdColumn(id?: number): number | null {
    return id !== undefined && Number.isInteger(id) && id > 0 && id <= ID_MAX ? id : null;
  }

  /**
   * Maps the request principal to the stored actor. A token without an
   * application user is recorded by its subject, never as a user.
   */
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

  /**
   * Finds the cycle of the accessed data from the record it belongs to. The cycle
   * is never assumed: without a matching record the entry has none.
   */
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
   * Cycle named by the caller of a list. Delivered rows prove that the cycle
   * exists; when nothing was delivered it is stored only if it does.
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

  /** Identifier filters that were applied: the services ignore a missing, non-numeric or zero value. */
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
   * Filters and paging of an audit log read. The action filter is free text in the
   * request: it is stored only when it is an access audit action or, for the
   * assessment changes, an action name that matched entries. The database compares
   * it ignoring case and trailing spaces, so a match alone does not make it a name.
   */
  private describeAuditLogRead(read: AuditLogRead): AccessAuditDetails {
    const { action, changedBy, dateFrom, dateTo, page, limit } = read.query ?? {};
    const details: AccessAuditDetails = this.describeFilters({ changedBy, page, limit });
    const isKnownAction = read.source
      ? ACCESS_AUDIT_ACTIONS.includes(action as AccessAuditAction)
      : Boolean(read.total);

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

  /**
   * A unique violation on the event id means the web client sent a report with an id
   * that is already stored. Returns that entry, or null when the write failed for
   * any other reason or the entry cannot be read.
   */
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
      `Access audit entry not stored (${action}, ${context}): ${this.describeFailure(error)}`,
    );

    return new ServiceUnavailableException({
      statusCode: 503,
      message: 'The request could not be completed. Please try again.',
      error: 'AUDIT_LOG_UNAVAILABLE',
    });
  }

  /** Error class and code only: database messages can echo the rejected values. */
  private describeFailure(error: unknown): string {
    if (!(error instanceof Error)) {
      return 'UnknownError';
    }

    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${error.name} ${code}` : error.name;
  }
}
