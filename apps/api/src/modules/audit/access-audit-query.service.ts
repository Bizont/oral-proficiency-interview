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
  CombinedAuditLogItem,
  CombinedAuditLogListing,
  MAX_ID,
} from './access-audit.types';

const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 1000;
// Ids are 32-bit integers, so no log holds rows past this offset
const MAX_SKIPPED_ROWS = MAX_ID;
export const MAX_COMBINED_ENTRIES = 100000;
// Rows read per query while a page of the combined listing is written
const BATCH_SIZE = 2000;
// Rows read per query when only their place in the listing is needed
const KEY_BATCH_SIZE = 20000;

const NEWEST_ENTRIES_FIRST = [
  { recordedAt: 'desc' },
  { id: 'desc' },
] satisfies Prisma.AccessAuditLogOrderByWithRelationInput[];

const NEWEST_CHANGES_FIRST = [
  { changedAt: 'desc' },
  { id: 'desc' },
] satisfies Prisma.AssessmentAuditLogOrderByWithRelationInput[];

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

// Users and student numbers that a set of entries refers to
interface EntryReferences {
  users: Map<number, AccessAuditUser>;
  studentNumbers: Map<number, string>;
}

// Rows of one log that matched when the read started. Rows written later
// have a higher id, so they stay out of the listing.
interface MatchedRows<Where> {
  where: Where;
  total: number;
  lastId: number;
}

type MatchedEntries = MatchedRows<Prisma.AccessAuditLogWhereInput>;
type MatchedChanges = MatchedRows<Prisma.AssessmentAuditLogWhereInput>;

// How far the read of one log got: the millisecond of the last row read and
// how many rows of that millisecond were read. Rows are stored with a finer
// time than a Date holds, so the rows of one millisecond are counted; their
// ids do not tell in which order the database returns them.
interface ReadPosition {
  recordedAt: Date;
  rowsRead: number;
}

// A row of either log, reduced to its place in the combined listing
interface RowKey {
  source: CombinedAuditLogItem['source'];
  recordedAt: Date;
}

// How far each log was read by the rows that belong to the earlier pages
interface PageStart {
  entry?: ReadPosition;
  change?: ReadPosition;
}

/** Reads a batched listing item by item. */
class BatchReader<Item> {
  private batch: Item[] = [];
  private position = 0;
  private hasEnded = false;

  constructor(private readonly batches: AsyncIterator<Item[]>) {}

  /** Next item, or undefined at the end of the listing. */
  async next(): Promise<Item | undefined> {
    while (this.position === this.batch.length && !this.hasEnded) {
      const next = await this.batches.next();
      this.hasEnded = next.done === true;
      this.batch = next.done ? [] : next.value;
      this.position = 0;
    }
    if (this.position === this.batch.length) {
      return undefined;
    }
    this.position += 1;

    return this.batch[this.position - 1];
  }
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
    this.assertValidPaging(page, limit, MAX_PAGE_SIZE);

    const where = this.accessEntryFilter(query);
    const [entries, total] = await Promise.all([
      this.prisma.accessAuditLog.findMany({
        where,
        // id as tie-breaker so pages never overlap
        orderBy: NEWEST_ENTRIES_FIRST,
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
   * Get a page of assessment changes and access audit entries together, newest
   * first, in one shape. A page holds up to MAX_COMBINED_ENTRIES and is read in
   * batches while the response is written. Students are returned by id and
   * number, not by name; change values are returned as stored.
   */
  async findCombinedEntries(query: AuditLogQuery): Promise<CombinedAuditLogListing> {
    const page = query.page ?? 1;
    const limit = query.limit ?? MAX_COMBINED_ENTRIES;
    this.assertValidIds(query);
    this.assertValidDates(query);
    this.assertValidPaging(page, limit, MAX_COMBINED_ENTRIES);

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

    const [entries, changes] = await Promise.all([
      readsEntries ? this.matchEntries(entryFilter) : { where: entryFilter, total: 0, lastId: 0 },
      readsChanges ? this.matchChanges(changeFilter) : { where: changeFilter, total: 0, lastId: 0 },
    ]);
    const total = entries.total + changes.total;
    const skip = (page - 1) * limit;
    const recordCount = Math.max(Math.min(limit, total - skip), 0);

    return {
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      recordCount,
      batches: await this.startReading(
        this.assertComplete(this.readCombinedPage(entries, changes, skip, limit), recordCount),
      ),
    };
  }

  private async matchEntries(where: Prisma.AccessAuditLogWhereInput): Promise<MatchedEntries> {
    const { _count, _max } = await this.prisma.accessAuditLog.aggregate({
      where,
      _count: true,
      _max: { id: true },
    });

    return { where, total: _count, lastId: _max.id ?? 0 };
  }

  private async matchChanges(where: Prisma.AssessmentAuditLogWhereInput): Promise<MatchedChanges> {
    const { _count, _max } = await this.prisma.assessmentAuditLog.aggregate({
      where,
      _count: true,
      _max: { id: true },
    });

    return { where, total: _count, lastId: _max.id ?? 0 };
  }

  /**
   * Read the first batch right away, so a listing that cannot be read fails
   * before the read is recorded and before the response starts.
   */
  private async startReading<Item>(
    batches: AsyncGenerator<Item[]>,
  ): Promise<AsyncIterable<Item[]>> {
    const first = await batches.next();

    return (async function* () {
      if (!first.done) {
        yield first.value;
        yield* batches;
      }
    })();
  }

  /** Read one page of the combined listing: up to limit rows after the ones of the earlier pages. */
  private async *readCombinedPage(
    entries: MatchedEntries,
    changes: MatchedChanges,
    skip: number,
    limit: number,
  ): AsyncGenerator<CombinedAuditLogItem[]> {
    // A page past the last one has nothing to read
    if (skip >= entries.total + changes.total) {
      return;
    }

    const start = await this.findPageStart(entries, changes, skip);

    yield* this.mergeNewestFirst(
      this.toCombinedItems(this.toAccessItems(this.readEntries(entries, limit, start.entry))),
      this.toChangeItems(this.readChanges(changes, limit, start.change)),
      limit,
    );
  }

  /**
   * Find where a page starts: how far each log is read by the rows that belong
   * to the earlier pages. Only the place of those rows is read.
   */
  private async findPageStart(
    entries: MatchedEntries,
    changes: MatchedChanges,
    skip: number,
  ): Promise<PageStart> {
    const start: PageStart = {};
    const earlierRows = this.mergeNewestFirst(
      this.readEntryKeys(entries, skip),
      this.readChangeKeys(changes, skip),
      skip,
    );

    for await (const keys of earlierRows) {
      for (const key of keys) {
        if (key.source === 'ACCESS') {
          start.entry = this.positionAfter(key.recordedAt, start.entry);
        } else {
          start.change = this.positionAfter(key.recordedAt, start.change);
        }
      }
    }

    return start;
  }

  /** Read up to limit matched access audit entries newest first, from a position if given. */
  private readEntries(
    matched: MatchedEntries,
    limit: number,
    from?: ReadPosition,
  ): AsyncGenerator<AccessAuditLog[]> {
    return this.readInBatches(
      (take, position) =>
        this.prisma.accessAuditLog.findMany({ ...this.entriesFrom(matched, position), take }),
      (entry) => entry.recordedAt,
      this.rowsToRead(matched, limit),
      BATCH_SIZE,
      from,
    );
  }

  /** Read the place of up to limit matched access audit entries, newest first. */
  private readEntryKeys(matched: MatchedEntries, limit: number): AsyncGenerator<RowKey[]> {
    return this.readInBatches(
      async (take, position) => {
        const keys = await this.prisma.accessAuditLog.findMany({
          ...this.entriesFrom(matched, position),
          select: { recordedAt: true },
          take,
        });

        return keys.map((key): RowKey => ({ source: 'ACCESS', recordedAt: key.recordedAt }));
      },
      (key) => key.recordedAt,
      this.rowsToRead(matched, limit),
      KEY_BATCH_SIZE,
    );
  }

  /** Read up to limit matched assessment changes newest first, from a position if given. */
  private readChanges(
    matched: MatchedChanges,
    limit: number,
    from?: ReadPosition,
  ): AsyncGenerator<AssessmentChange[]> {
    return this.readInBatches(
      (take, position) =>
        this.prisma.assessmentAuditLog.findMany({
          ...this.changesFrom(matched, position),
          select: ASSESSMENT_CHANGE_SELECT,
          take,
        }),
      (change) => change.changedAt,
      this.rowsToRead(matched, limit),
      BATCH_SIZE,
      from,
    );
  }

  /** Read the place of up to limit matched assessment changes, newest first. */
  private readChangeKeys(matched: MatchedChanges, limit: number): AsyncGenerator<RowKey[]> {
    return this.readInBatches(
      async (take, position) => {
        const keys = await this.prisma.assessmentAuditLog.findMany({
          ...this.changesFrom(matched, position),
          select: { changedAt: true },
          take,
        });

        return keys.map((key): RowKey => ({ source: 'ASSESSMENT', recordedAt: key.changedAt }));
      },
      (key) => key.recordedAt,
      this.rowsToRead(matched, limit),
      KEY_BATCH_SIZE,
    );
  }

  /** A log where nothing matched is not read. */
  private rowsToRead(matched: MatchedRows<unknown>, limit: number): number {
    return matched.total > 0 ? limit : 0;
  }

  /**
   * Read rows one batch per query. Each batch continues where the previous
   * one ended, so no row is read twice or skipped.
   */
  private async *readInBatches<Row>(
    readBatch: (take: number, position?: ReadPosition) => Promise<Row[]>,
    timeOf: (row: Row) => Date,
    limit: number,
    batchSize: number,
    from?: ReadPosition,
  ): AsyncGenerator<Row[]> {
    let remaining = limit;
    let position = from;

    while (remaining > 0) {
      const take = Math.min(remaining, batchSize);
      const rows = await readBatch(take, position);
      if (rows.length > 0) {
        yield rows;
      }
      if (rows.length < take) {
        return;
      }
      remaining -= rows.length;
      for (const row of rows) {
        position = this.positionAfter(timeOf(row), position);
      }
    }
  }

  /** Position of a read after one more row, given the position before that row. */
  private positionAfter(recordedAt: Date, previous?: ReadPosition): ReadPosition {
    if (previous && previous.recordedAt.getTime() === recordedAt.getTime()) {
      return { recordedAt, rowsRead: previous.rowsRead + 1 };
    }

    return { recordedAt, rowsRead: 1 };
  }

  /** Matched access audit entries left to read from a position, newest first. */
  private entriesFrom(matched: MatchedEntries, position?: ReadPosition) {
    return {
      where: {
        AND: [
          matched.where,
          { id: { lte: matched.lastId } },
          position ? { recordedAt: { lt: this.nextMillisecond(position.recordedAt) } } : {},
        ],
      },
      orderBy: NEWEST_ENTRIES_FIRST,
      skip: position?.rowsRead,
    } satisfies Prisma.AccessAuditLogFindManyArgs;
  }

  /** Matched assessment changes left to read from a position, newest first. */
  private changesFrom(matched: MatchedChanges, position?: ReadPosition) {
    return {
      where: {
        AND: [
          matched.where,
          { id: { lte: matched.lastId } },
          position ? { changedAt: { lt: this.nextMillisecond(position.recordedAt) } } : {},
        ],
      },
      orderBy: NEWEST_CHANGES_FIRST,
      skip: position?.rowsRead,
    } satisfies Prisma.AssessmentAuditLogFindManyArgs;
  }

  /**
   * A read continues from the millisecond of its position, after the rows of
   * that millisecond it already read: every earlier row sorts before this one.
   */
  private nextMillisecond(time: Date): Date {
    return new Date(time.getTime() + 1);
  }

  private async *toAccessItems(
    batches: AsyncIterable<AccessAuditLog[]>,
  ): AsyncGenerator<AccessAuditLogItem[]> {
    for await (const entries of batches) {
      const references = await this.findReferences(
        entries.map((entry) => entry.actorUserId),
        entries.map((entry) => entry.studentId),
      );
      yield entries.map((entry) => this.toAccessItem(entry, references));
    }
  }

  private async *toCombinedItems(
    batches: AsyncIterable<AccessAuditLogItem[]>,
  ): AsyncGenerator<CombinedAuditLogItem[]> {
    for await (const items of batches) {
      yield items.map((item) => ({
        source: 'ACCESS' as const,
        ...item,
        fieldName: null,
        oldValue: null,
        newValue: null,
      }));
    }
  }

  private async *toChangeItems(
    batches: AsyncIterable<AssessmentChange[]>,
  ): AsyncGenerator<CombinedAuditLogItem[]> {
    for await (const changes of batches) {
      const references = await this.findReferences(
        changes.map((change) => change.changedBy),
        changes.map((change) => change.assessment.studentId),
      );
      yield changes.map((change) => this.toChangeItem(change, references));
    }
  }

  /**
   * Merge up to limit rows of two listings that are each sorted newest first.
   * Within the same timestamp the access entries go first, then the assessment
   * changes.
   */
  private async *mergeNewestFirst<Row extends { recordedAt: Date }>(
    entryBatches: AsyncIterable<Row[]>,
    changeBatches: AsyncIterable<Row[]>,
    limit: number,
  ): AsyncGenerator<Row[]> {
    const entries = new BatchReader(entryBatches[Symbol.asyncIterator]());
    const changes = new BatchReader(changeBatches[Symbol.asyncIterator]());
    let batch: Row[] = [];
    let remaining = limit;
    let entry = await entries.next();
    let change = await changes.next();

    while (remaining > 0 && (entry || change)) {
      remaining -= 1;
      if (entry && (!change || entry.recordedAt.getTime() >= change.recordedAt.getTime())) {
        batch.push(entry);
        entry = remaining > 0 ? await entries.next() : undefined;
      } else if (change) {
        batch.push(change);
        change = remaining > 0 ? await changes.next() : undefined;
      }
      if (batch.length === BATCH_SIZE) {
        yield batch;
        batch = [];
      }
    }
    if (batch.length > 0) {
      yield batch;
    }
  }

  /**
   * Fail the response when it does not hold the entries that were counted:
   * rows were deleted, or committed late, while it was written.
   */
  private async *assertComplete<Item>(
    batches: AsyncIterable<Item[]>,
    expected: number,
  ): AsyncGenerator<Item[]> {
    let delivered = 0;
    for await (const batch of batches) {
      delivered += batch.length;
      yield batch;
    }
    if (delivered !== expected) {
      throw new Error(`The audit log listing delivered ${delivered} of ${expected} entries`);
    }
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

  private assertValidPaging(page: number, limit: number, maxLimit: number): void {
    const isPositiveInteger = (value: number) => Number.isInteger(value) && value > 0;

    if (!isPositiveInteger(page)) {
      throw new BadRequestException('page must be a positive integer');
    }
    if (!isPositiveInteger(limit) || limit > maxLimit) {
      throw new BadRequestException(`limit must be between 1 and ${maxLimit}`);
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
