import { BadRequestException, Injectable } from '@nestjs/common';
import { AccessAuditLog, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ACCESS_AUDIT_ACTIONS,
  AccessAuditAction,
  AccessAuditDetails,
  AccessAuditLogItem,
  AccessAuditLogPage,
  AuditLogQuery,
} from './access-audit.types';

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 1000;
/** Entry ids are 32-bit integers, so no entry lies beyond this number of skipped rows. */
const MAX_SKIPPED_ROWS = 2147483647;

type AccessAuditUser = NonNullable<AccessAuditLogItem['user']>;

/** Reads the access audit log for the audit log listing. */
@Injectable()
export class AccessAuditQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Page of access audit entries, newest first, in the envelope of the audit log
   * listing. Entries carry identifiers only; the student number and the acting
   * user are resolved here, and no student name is returned.
   */
  async findEntries(query: AuditLogQuery): Promise<AccessAuditLogPage> {
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    this.assertValid({ ...query, page, limit });

    const where: Prisma.AccessAuditLogWhereInput = {
      assessmentId: query.assessmentId,
      action: query.action,
      actorUserId: query.changedBy,
      recordedAt: { gte: query.dateFrom, lte: query.dateTo },
    };

    const [entries, total] = await Promise.all([
      this.prisma.accessAuditLog.findMany({
        where,
        // The id breaks ties so that pages do not overlap.
        orderBy: [{ recordedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.accessAuditLog.count({ where }),
    ]);

    const [users, studentNumbers] = await Promise.all([
      this.findUsers(entries),
      this.findStudentNumbers(entries),
    ]);

    return {
      data: entries.map((entry) => ({
        id: entry.id,
        eventId: entry.eventId,
        action: entry.action,
        origin: entry.origin,
        recordedAt: entry.recordedAt,
        clientOccurredAt: entry.clientOccurredAt,
        actorType: entry.actorType,
        actorUserId: entry.actorUserId,
        actorSubject: entry.actorSubject,
        user: (entry.actorUserId !== null && users.get(entry.actorUserId)) || null,
        context: entry.context,
        studentId: entry.studentId,
        studentNumber: (entry.studentId !== null && studentNumbers.get(entry.studentId)) || null,
        assessmentId: entry.assessmentId,
        classId: entry.classId,
        recordingId: entry.recordingId,
        cycleId: entry.cycleId,
        recordCount: entry.recordCount,
        details: entry.details ? (JSON.parse(entry.details) as AccessAuditDetails) : null,
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /** Rejects a filter the listing cannot apply as sent, instead of ignoring it. */
  private assertValid(query: AuditLogQuery): void {
    const isId = (value?: number) => value === undefined || (Number.isInteger(value) && value > 0);
    // The database holds the years 1 to 9999.
    const isDate = (value?: Date) =>
      value === undefined ||
      (!Number.isNaN(value.getTime()) &&
        value.getUTCFullYear() >= 1 &&
        value.getUTCFullYear() <= 9999);

    if (!isId(query.assessmentId)) {
      throw new BadRequestException('assessmentId must be a positive integer');
    }
    if (!isId(query.changedBy)) {
      throw new BadRequestException('changedBy must be a positive integer');
    }
    if (
      query.action !== undefined &&
      !ACCESS_AUDIT_ACTIONS.includes(query.action as AccessAuditAction)
    ) {
      throw new BadRequestException('action must be an access audit action');
    }
    if (!isDate(query.dateFrom) || !isDate(query.dateTo)) {
      throw new BadRequestException('dateFrom and dateTo must be valid dates');
    }
    if (!isId(query.page)) {
      throw new BadRequestException('page must be a positive integer');
    }
    if (!isId(query.limit) || (query.limit as number) > MAX_PAGE_SIZE) {
      throw new BadRequestException(`limit must be between 1 and ${MAX_PAGE_SIZE}`);
    }
    if (((query.page as number) - 1) * (query.limit as number) > MAX_SKIPPED_ROWS) {
      throw new BadRequestException('page is out of range');
    }
  }

  private async findUsers(entries: AccessAuditLog[]): Promise<Map<number, AccessAuditUser>> {
    const ids = this.distinct(entries.map((entry) => entry.actorUserId));
    if (ids.length === 0) {
      return new Map();
    }

    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, firstName: true, lastName: true, email: true },
    });

    return new Map(users.map((user) => [user.id, user]));
  }

  private async findStudentNumbers(entries: AccessAuditLog[]): Promise<Map<number, string>> {
    const ids = this.distinct(entries.map((entry) => entry.studentId));
    if (ids.length === 0) {
      return new Map();
    }

    const students = await this.prisma.student.findMany({
      where: { id: { in: ids } },
      select: { id: true, studentNumber: true },
    });

    return new Map(students.map((student) => [student.id, student.studentNumber]));
  }

  private distinct(ids: (number | null)[]): number[] {
    return [...new Set(ids.filter((id): id is number => id !== null))];
  }
}
