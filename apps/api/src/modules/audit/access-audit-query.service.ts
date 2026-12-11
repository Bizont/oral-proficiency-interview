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
  COMBINED_AUDIT_SOURCE,
  CombinedAuditLogItem,
  CombinedAuditLogPage,
  MAX_ID,
} from './access-audit.types';

const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 1000;
// Ids are 32-bit integers, so there is nothing to read past this offset
const MAX_SKIPPED_ROWS = MAX_ID;
export const MAX_COMBINED_ENTRIES = 100000;

const ASSESSMENT_CHANGE_SELECT = {
  id: true,
  assessmentId: true,
  action: true,
  fieldName: true,
  oldValue: true,
  newValue: true,
  changedBy: true,
  changedAt: true,
  assessment: { select: { studentId: true, cycleId: true } },
} satisfies Prisma.AssessmentAuditLogSelect;

type AssessmentChange = Prisma.AssessmentAuditLogGetPayload<{
  select: typeof ASSESSMENT_CHANGE_SELECT;
}>;

type AccessAuditUser = NonNullable<AccessAuditLogItem['user']>;

// Users and student numbers the entries refer to, loaded once per listing
interface EntryReferences {
  users: Map<number, AccessAuditUser>;
  studentNumbers: Map<number, string>;
}

@Injectable()
export class AccessAuditQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Get a page of access audit entries, newest first. Entries only store ids:
   * the user and the student number are looked up here, and no student name
   * is returned.
   */
  async findEntries(query: AuditLogQuery): Promise<AccessAuditLogPage> {
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    this.assertValidIds(query);
    if (query.action !== undefined && !this.isAccessAction(query.action)) {
      throw new BadRequestException('action must be an access audit action');
    }
    this.assertValidDates(query);
    this.assertValidPaging(page, limit);

    const where = this.accessEntryFilter(query);
    const [entries, total] = await Promise.all([
      this.prisma.accessAuditLog.findMany({
        where,
        // id as tie-breaker so pages never overlap
        orderBy: [{ recordedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.accessAuditLog.count({ where }),
    ]);
    const references = await this.findReferences(
      entries.map((entry) => entry.actorUserId),
      entries.map((entry) => entry.studentId),
    );

    return {
      data: entries.map((entry) => this.toAccessItem(entry, references)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Get assessment changes and access audit entries together, newest first, in
   * one shape and without paging. A request that matches more than
   * MAX_COMBINED_ENTRIES is rejected and has to be narrowed by date. Students are
   * returned by id and number, not by name; change values are returned as stored.
   */
  async findCombinedEntries(query: AuditLogQuery): Promise<CombinedAuditLogPage> {
    this.assertValidIds(query);
    this.assertValidDates(query);
    if (query.page !== undefined || query.limit !== undefined) {
      throw new BadRequestException(
        `page and limit do not apply to source=${COMBINED_AUDIT_SOURCE}`,
      );
    }

    // An access audit action reads only the access entries;
    // any other action reads only the assessment changes
    const readsEntries = query.action === undefined || this.isAccessAction(query.action);
    const readsChanges = query.action === undefined || !this.isAccessAction(query.action);
    const entryFilter = this.accessEntryFilter(query);
    const changeFilter: Prisma.AssessmentAuditLogWhereInput = {
      assessmentId: query.assessmentId,
      assessment: query.studentId === undefined ? undefined : { studentId: query.studentId },
      action: query.action,
      changedBy: query.changedBy,
      changedAt: { gte: query.dateFrom, lte: query.dateTo },
    };

    const [entryTotal, changeTotal] = await Promise.all([
      readsEntries ? this.prisma.accessAuditLog.count({ where: entryFilter }) : 0,
      readsChanges ? this.prisma.assessmentAuditLog.count({ where: changeFilter }) : 0,
    ]);
    this.assertFitsOneResponse(entryTotal + changeTotal);

    const [entries, changes] = await Promise.all([
      readsEntries ? this.prisma.accessAuditLog.findMany({ where: entryFilter }) : [],
      readsChanges
        ? this.prisma.assessmentAuditLog.findMany({
            where: changeFilter,
            select: ASSESSMENT_CHANGE_SELECT,
          })
        : [],
    ]);
    // Rows written after the count can still push the result over the limit
    this.assertFitsOneResponse(entries.length + changes.length);
    const references = await this.findReferences(
      [...entries.map((entry) => entry.actorUserId), ...changes.map((change) => change.changedBy)],
      [
        ...entries.map((entry) => entry.studentId),
        ...changes.map((change) => change.assessment.studentId),
      ],
    );

    const data: CombinedAuditLogItem[] = [
      ...changes.map((change) => this.toChangeItem(change, references)),
      ...entries.map((entry) => ({
        source: 'ACCESS' as const,
        ...this.toAccessItem(entry, references),
        fieldName: null,
        oldValue: null,
        newValue: null,
      })),
    ];
    // Stable order within the same timestamp: by source, then newest id first
    data.sort(
      (a, b) =>
        b.recordedAt.getTime() - a.recordedAt.getTime() ||
        a.source.localeCompare(b.source) ||
        b.id - a.id,
    );

    return {
      data,
      meta: {
        total: data.length,
        page: 1,
        limit: MAX_COMBINED_ENTRIES,
        totalPages: data.length > 0 ? 1 : 0,
      },
    };
  }

  /** Reject invalid id filters instead of ignoring them. */
  private assertValidIds(query: AuditLogQuery): void {
    const isId = (value?: number) =>
      value === undefined || (Number.isInteger(value) && value > 0 && value <= MAX_ID);

    if (!isId(query.assessmentId)) {
      throw new BadRequestException('assessmentId must be a positive integer');
    }
    if (!isId(query.studentId)) {
      throw new BadRequestException('studentId must be a positive integer');
    }
    if (!isId(query.changedBy)) {
      throw new BadRequestException('changedBy must be a positive integer');
    }
  }

  private assertValidDates(query: AuditLogQuery): void {
    // The database only stores years 1 to 9999
    const isDate = (value?: Date) =>
      value === undefined ||
      (!Number.isNaN(value.getTime()) &&
        value.getUTCFullYear() >= 1 &&
        value.getUTCFullYear() <= 9999);

    if (!isDate(query.dateFrom) || !isDate(query.dateTo)) {
      throw new BadRequestException('dateFrom and dateTo must be valid dates');
    }
  }

  /** The combined listing is merged in memory, so its size is capped. */
  private assertFitsOneResponse(total: number): void {
    if (total > MAX_COMBINED_ENTRIES) {
      throw new BadRequestException(
        `The request matches more than ${MAX_COMBINED_ENTRIES} entries. Narrow it with dateFrom and dateTo.`,
      );
    }
  }

  private assertValidPaging(page: number, limit: number): void {
    const isPositiveInteger = (value: number) => Number.isInteger(value) && value > 0;

    if (!isPositiveInteger(page)) {
      throw new BadRequestException('page must be a positive integer');
    }
    if (!isPositiveInteger(limit) || limit > MAX_PAGE_SIZE) {
      throw new BadRequestException(`limit must be between 1 and ${MAX_PAGE_SIZE}`);
    }
    if ((page - 1) * limit > MAX_SKIPPED_ROWS) {
      throw new BadRequestException('page is out of range');
    }
  }

  private isAccessAction(action: string): boolean {
    return ACCESS_AUDIT_ACTIONS.includes(action as AccessAuditAction);
  }

  private accessEntryFilter(query: AuditLogQuery): Prisma.AccessAuditLogWhereInput {
    return {
      assessmentId: query.assessmentId,
      studentId: query.studentId,
      action: query.action,
      actorUserId: query.changedBy,
      recordedAt: { gte: query.dateFrom, lte: query.dateTo },
    };
  }

  private toAccessItem(
    entry: AccessAuditLog,
    { users, studentNumbers }: EntryReferences,
  ): AccessAuditLogItem {
    return {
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
    };
  }

  /** Map an assessment change to the combined shape. The actor is always an application user. */
  private toChangeItem(
    change: AssessmentChange,
    { users, studentNumbers }: EntryReferences,
  ): CombinedAuditLogItem {
    return {
      source: 'ASSESSMENT',
      id: change.id,
      eventId: null,
      action: change.action,
      origin: 'SERVER',
      recordedAt: change.changedAt,
      clientOccurredAt: null,
      actorType: 'USER',
      actorUserId: change.changedBy,
      actorSubject: null,
      user: users.get(change.changedBy) ?? null,
      context: null,
      studentId: change.assessment.studentId,
      studentNumber: studentNumbers.get(change.assessment.studentId) ?? null,
      assessmentId: change.assessmentId,
      classId: null,
      recordingId: null,
      cycleId: change.assessment.cycleId,
      recordCount: null,
      details: null,
      fieldName: change.fieldName,
      oldValue: change.oldValue,
      newValue: change.newValue,
    };
  }

  private async findReferences(
    userIds: (number | null)[],
    studentIds: (number | null)[],
  ): Promise<EntryReferences> {
    const [users, studentNumbers] = await Promise.all([
      this.findUsers(userIds),
      this.findStudentNumbers(studentIds),
    ]);

    return { users, studentNumbers };
  }

  private async findUsers(userIds: (number | null)[]): Promise<Map<number, AccessAuditUser>> {
    const ids = this.distinct(userIds);
    if (ids.length === 0) {
      return new Map();
    }

    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, firstName: true, lastName: true, email: true },
    });

    return new Map(users.map((user) => [user.id, user]));
  }

  private async findStudentNumbers(studentIds: (number | null)[]): Promise<Map<number, string>> {
    const ids = this.distinct(studentIds);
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
