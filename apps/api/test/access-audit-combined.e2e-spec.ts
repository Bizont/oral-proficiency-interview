import { Test, TestingModule } from '@nestjs/testing';
import { Logger, ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

type Role = 'ADMIN' | 'COORDINATOR' | 'EVALUATOR';
type Caller = Role | 'CLIENT';

interface CombinedItem {
  source: string;
  id: number;
  action: string;
  recordedAt: string;
  studentId: number | null;
}

const ROLES: Role[] = ['ADMIN', 'COORDINATOR', 'EVALUATOR'];

const userEmail = (role: string) => `access-audit-combined-${role.toLowerCase()}@test.com`;

const CYCLE_NAME = 'Access Audit Combined';
const SCHOOL_CODE = 'AA-COMB-1';
// No class has this id (the access audit log has no foreign keys)
const CLASS_ID = 2147480012;
const MAX_ENTRIES = 100000;

// Fixture entries use past dates so they never mix with other activity
const DAY = '2020-04-01';
const BULK_DAY = '2020-04-02';
const EMPTY_DAY = '2020-04-03';
const SAME_INSTANT_DAY = '2020-04-04';
const LARGE_DAY = '2020-04-05';
const PAGED_INSTANT_DAY = '2020-04-06';
const FINE_TIME_DAY = '2020-04-07';
const UNEVEN_TIME_DAY = '2020-04-08';
const FAR_PAGE_DAY = '2020-04-09';
const DELETED_DAY = '2020-04-10';
// More students than SQL Server accepts as parameters of one query (2100),
// and more entries than the listing reads in one query
const BULK_ENTRIES = 2200;
// Entries the combined listing reads from each log in one query
const READ_BATCH = 2000;
// Entries the combined listing locates in one query when it looks for the start of a page
const KEY_BATCH = 20000;
const BULK_STUDENT_ID = 2147000000;
const windowOf = (day: string) => `dateFrom=${day}T00:00:00.000Z&dateTo=${day}T23:59:59.000Z`;
const WINDOW = windowOf(DAY);
const minute = (index: number, day = DAY) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + index * 60_000);

const label = (item: CombinedItem) => `${item.source} ${item.action}`;

// Writing and reading thousands of entries takes longer than the default timeout
jest.setTimeout(30_000);

describe('Assessment changes and access audit entries in one listing (e2e)', () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;

  const clientSubject = 'access-audit-combined@clients';
  // Unsigned token: mock auth only reads the claims
  const mockClientToken = [{ alg: 'none' }, { sub: clientSubject, gty: 'client-credentials' }, {}]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');

  const userIds = {} as Record<Role, number>;
  let cycleId: number;
  let studentId: number;
  let otherStudentId: number;
  let assessmentId: number;
  let otherAssessmentId: number;

  const read = (query: string, caller: Caller = 'ADMIN') => {
    const pending = request(app.getHttpServer()).get(`/api/v1/audit/logs?${query}`);

    return caller === 'CLIENT'
      ? pending.set('Authorization', `Bearer ${mockClientToken}`)
      : pending.set('X-Mock-User-Id', String(userIds[caller]));
  };

  const lastEntryId = async () =>
    (await prisma.accessAuditLog.aggregate({ _max: { id: true } }))._max.id ?? 0;

  const entriesAfter = (entryId: number, caller: Caller = 'ADMIN') =>
    prisma.accessAuditLog.findMany({
      where: {
        id: { gt: entryId },
        ...(caller === 'CLIENT'
          ? { actorSubject: clientSubject }
          : { actorUserId: userIds[caller] }),
      },
      orderBy: { id: 'asc' },
    });

  const detailsOf = (entry: { details: string | null }) => JSON.parse(entry.details as string);

  // Two access audit entries and two assessment changes recorded at one instant
  const recordAtOneInstant = async (day: string) => {
    const instant = minute(0, day);
    for (const action of ['ACCESS_STUDENT_VIEW', 'ACCESS_STUDENT_SEARCH']) {
      await prisma.accessAuditLog.create({
        data: {
          actorType: 'USER',
          actorUserId: userIds.EVALUATOR,
          action,
          origin: 'SERVER',
          context: 'GET /admin/students',
          recordedAt: instant,
        },
      });
    }
    for (const action of ['ASSESSMENT_START', 'ASSESSMENT_COMPLETE']) {
      await prisma.assessmentAuditLog.create({
        data: { assessmentId, action, changedBy: userIds.EVALUATOR, changedAt: instant },
      });
    }
  };

  // Remove the fixtures of this suite, including leftovers from an interrupted run
  const removeFixtures = async () => {
    const ownUsers = await prisma.user.findMany({
      where: { email: { in: ROLES.map(userEmail) } },
      select: { id: true },
    });
    const ownUserIds = ownUsers.map((user) => user.id);

    await prisma.accessAuditLog.deleteMany({
      where: {
        OR: [
          { actorUserId: { in: ownUserIds } },
          { actorSubject: clientSubject },
          { recordedAt: { gte: minute(0), lt: minute(0, '2020-04-11') } },
        ],
      },
    });
    // Deleting an assessment also deletes its change history
    await prisma.assessment.deleteMany({ where: { cycle: { name: CYCLE_NAME } } });
    await prisma.student.deleteMany({ where: { school: { schoolCode: SCHOOL_CODE } } });
    await prisma.school.deleteMany({ where: { schoolCode: SCHOOL_CODE } });
    await prisma.assessmentCycle.deleteMany({ where: { name: CYCLE_NAME } });
    await prisma.user.deleteMany({ where: { id: { in: ownUserIds } } });
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    // Same adapter as the API: denials are recorded with the route Fastify matched
    app = moduleFixture.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.setGlobalPrefix('api/v1');
    prisma = app.get<PrismaService>(PrismaService);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    await removeFixtures();
    for (const role of ROLES) {
      const { id: roleId } = await prisma.role.upsert({
        where: { name: role },
        update: {},
        create: { name: role },
      });
      const user = await prisma.user.create({
        data: {
          email: userEmail(role),
          externalAuthId: `auth0|access-audit-combined-${role.toLowerCase()}`,
          firstName: 'Access Audit',
          lastName: role,
          userRoles: { create: { roleId } },
        },
      });
      userIds[role] = user.id;
    }

    const cycle = await prisma.assessmentCycle.create({
      data: {
        name: CYCLE_NAME,
        year: 2020,
        startsOn: new Date('2020-01-01'),
        endsOn: new Date('2020-12-31'),
      },
    });
    cycleId = cycle.id;
    const school = await prisma.school.create({
      data: { schoolCode: SCHOOL_CODE, name: 'Access Audit Combined School' },
    });
    const [student, otherStudent] = await Promise.all(
      ['001', '002'].map((suffix) =>
        prisma.student.create({
          data: {
            cycleId,
            schoolId: school.id,
            studentNumber: `AA-COMB-${suffix}`,
            firstName: 'Combfirst',
            lastName: 'Comblast',
          },
        }),
      ),
    );
    studentId = student.id;
    otherStudentId = otherStudent.id;
    assessmentId = (await prisma.assessment.create({ data: { cycleId, studentId } })).id;
    otherAssessmentId = (
      await prisma.assessment.create({ data: { cycleId, studentId: otherStudentId } })
    ).id;

    await prisma.assessmentAuditLog.createMany({
      data: [
        {
          assessmentId,
          action: 'ASSESSMENT_START',
          fieldName: 'status',
          oldValue: 'NOT_STARTED',
          newValue: 'IN_PROGRESS',
          changedBy: userIds.EVALUATOR,
          changedAt: minute(1),
        },
        {
          assessmentId,
          action: 'SCORE_CHANGE',
          fieldName: 'opiLevelId',
          oldValue: '3',
          newValue: '4',
          changedBy: userIds.EVALUATOR,
          changedAt: minute(4),
        },
        {
          assessmentId: otherAssessmentId,
          action: 'ASSESSMENT_COMPLETE',
          changedBy: userIds.COORDINATOR,
          changedAt: minute(6),
        },
      ],
    });

    const evaluator = { actorType: 'USER', actorUserId: userIds.EVALUATOR };
    const coordinator = { actorType: 'USER', actorUserId: userIds.COORDINATOR };
    const entries: Omit<Prisma.AccessAuditLogCreateManyInput, 'origin'>[] = [
      {
        ...evaluator,
        action: 'ACCESS_STUDENT_VIEW',
        context: 'GET /admin/students/:id',
        studentId,
        cycleId,
        recordedAt: minute(0),
      },
      {
        ...evaluator,
        action: 'ACCESS_ASSESSMENT_VIEW',
        context: 'GET /assessments/:id',
        assessmentId,
        studentId,
        cycleId,
        recordedAt: minute(2),
      },
      {
        ...coordinator,
        action: 'ACCESS_STUDENT_LIST',
        context: 'GET /evaluator/classes/:classId/students',
        classId: CLASS_ID,
        cycleId,
        recordCount: 2,
        details: '{"automatic":true}',
        recordedAt: minute(3),
      },
      {
        actorType: 'CLIENT',
        actorSubject: clientSubject,
        action: 'ACCESS_DENIED',
        context: 'GET /admin/students',
        details: '{"reason":"FORBIDDEN"}',
        // Same timestamp as the score change
        recordedAt: minute(4),
      },
      {
        ...coordinator,
        action: 'ACCESS_ASSESSMENT_VIEW',
        context: 'GET /assessments/:id',
        assessmentId: otherAssessmentId,
        studentId: otherStudentId,
        cycleId,
        recordedAt: minute(5),
      },
      {
        actorType: 'USER',
        actorUserId: userIds.ADMIN,
        action: 'EXPORT_AUDIT_LOG',
        context: 'GET /audit/logs',
        recordCount: 25,
        recordedAt: minute(7),
      },
    ];
    await prisma.accessAuditLog.createMany({
      data: entries.map((entry) => ({ ...entry, origin: 'SERVER' })),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await removeFixtures();
    await app.close();
  });

  describe('Delivery', () => {
    it('should deliver the entries of both logs together, newest first', async () => {
      const response = await read(`source=ALL&${WINDOW}`).expect(200);

      expect(response.body.meta).toEqual({
        total: 9,
        page: 1,
        limit: MAX_ENTRIES,
        totalPages: 1,
      });
      expect(response.body.data.map(label)).toEqual([
        'ACCESS EXPORT_AUDIT_LOG',
        'ASSESSMENT ASSESSMENT_COMPLETE',
        'ACCESS ACCESS_ASSESSMENT_VIEW',
        'ACCESS ACCESS_DENIED',
        'ASSESSMENT SCORE_CHANGE',
        'ACCESS ACCESS_STUDENT_LIST',
        'ACCESS ACCESS_ASSESSMENT_VIEW',
        'ASSESSMENT ASSESSMENT_START',
        'ACCESS ACCESS_STUDENT_VIEW',
      ]);
    });

    it('should deliver an assessment change with its student, cycle and changed values', async () => {
      const response = await read(`source=ALL&action=SCORE_CHANGE&${WINDOW}`).expect(200);

      expect(response.body.data).toEqual([
        {
          source: 'ASSESSMENT',
          id: expect.any(Number),
          eventId: null,
          action: 'SCORE_CHANGE',
          origin: 'SERVER',
          recordedAt: `${DAY}T00:04:00.000Z`,
          clientOccurredAt: null,
          actorType: 'USER',
          actorUserId: userIds.EVALUATOR,
          actorSubject: null,
          user: {
            id: userIds.EVALUATOR,
            firstName: 'Access Audit',
            lastName: 'EVALUATOR',
            email: userEmail('EVALUATOR'),
          },
          context: null,
          studentId,
          studentNumber: 'AA-COMB-001',
          assessmentId,
          classId: null,
          recordingId: null,
          cycleId,
          recordCount: null,
          details: null,
          fieldName: 'opiLevelId',
          oldValue: '3',
          newValue: '4',
        },
      ]);
    });

    it('should deliver an access audit entry in the same shape, without changed values', async () => {
      const response = await read(`source=ALL&action=ACCESS_STUDENT_VIEW&${WINDOW}`).expect(200);

      expect(response.body.data).toEqual([
        {
          source: 'ACCESS',
          id: expect.any(Number),
          eventId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
          action: 'ACCESS_STUDENT_VIEW',
          origin: 'SERVER',
          recordedAt: `${DAY}T00:00:00.000Z`,
          clientOccurredAt: null,
          actorType: 'USER',
          actorUserId: userIds.EVALUATOR,
          actorSubject: null,
          user: {
            id: userIds.EVALUATOR,
            firstName: 'Access Audit',
            lastName: 'EVALUATOR',
            email: userEmail('EVALUATOR'),
          },
          context: 'GET /admin/students/:id',
          studentId,
          studentNumber: 'AA-COMB-001',
          assessmentId: null,
          classId: null,
          recordingId: null,
          cycleId,
          recordCount: null,
          details: null,
          fieldName: null,
          oldValue: null,
          newValue: null,
        },
      ]);
    });

    it('should deliver every entry with the same fields', async () => {
      const response = await read(`source=ALL&${WINDOW}`).expect(200);

      const fields = response.body.data.map((item: CombinedItem) => Object.keys(item).sort());
      expect(new Set(fields.map(String)).size).toBe(1);
      expect(fields[0]).toHaveLength(23);
    });

    it('should not deliver student names', async () => {
      const response = await read(`source=ALL&${WINDOW}`).expect(200);

      const delivered = JSON.stringify(response.body);
      expect(delivered).toContain('AA-COMB-001');
      expect(delivered).toContain('AA-COMB-002');
      expect(delivered).not.toContain('Combfirst');
      expect(delivered).not.toContain('Comblast');
    });

    it('should keep a fixed order among the entries of one instant', async () => {
      await recordAtOneInstant(SAME_INSTANT_DAY);

      const response = await read(`source=ALL&${windowOf(SAME_INSTANT_DAY)}`).expect(200);

      // Sorted by source, then newest id first
      expect(response.body.data.map(label)).toEqual([
        'ACCESS ACCESS_STUDENT_SEARCH',
        'ACCESS ACCESS_STUDENT_VIEW',
        'ASSESSMENT ASSESSMENT_COMPLETE',
        'ASSESSMENT ASSESSMENT_START',
      ]);
    });

    it('should deliver thousands of entries, each for a different student', async () => {
      await prisma.accessAuditLog.createMany({
        data: Array.from({ length: BULK_ENTRIES }, (_, index) => ({
          actorType: 'USER',
          actorUserId: userIds.EVALUATOR,
          action: 'ACCESS_STUDENT_VIEW',
          origin: 'SERVER',
          context: 'GET /admin/students/:id',
          studentId: BULK_STUDENT_ID + index,
          recordedAt: minute(index % 1000, BULK_DAY),
        })),
      });

      const response = await read(`source=ALL&${windowOf(BULK_DAY)}`).expect(200);

      const delivered: CombinedItem[] = response.body.data;
      expect(response.body.meta.total).toBe(BULK_ENTRIES);
      expect(delivered).toHaveLength(BULK_ENTRIES);
      expect(new Set(delivered.map((item) => item.id)).size).toBe(BULK_ENTRIES);
      expect(new Set(delivered.map((item) => item.studentId)).size).toBe(BULK_ENTRIES);
    });

    it('should deliver an empty listing when nothing matches', async () => {
      const response = await read(`source=ALL&${windowOf(EMPTY_DAY)}`).expect(200);

      expect(response.body).toEqual({
        data: [],
        meta: { total: 0, page: 1, limit: MAX_ENTRIES, totalPages: 0 },
      });
    });
  });

  describe('Pages', () => {
    // The date window holds nine entries
    it('should deliver the newest entries and tell how many pages match when one page cannot hold them', async () => {
      const response = await read(`source=ALL&${WINDOW}&limit=4`).expect(200);

      expect(response.body.meta).toEqual({ total: 9, page: 1, limit: 4, totalPages: 3 });
      expect(response.body.data.map(label)).toEqual([
        'ACCESS EXPORT_AUDIT_LOG',
        'ASSESSMENT ASSESSMENT_COMPLETE',
        'ACCESS ACCESS_ASSESSMENT_VIEW',
        'ACCESS ACCESS_DENIED',
      ]);
    });

    it('should deliver the entries that follow in the next pages', async () => {
      const second = await read(`source=ALL&${WINDOW}&limit=4&page=2`).expect(200);
      const third = await read(`source=ALL&${WINDOW}&limit=4&page=3`).expect(200);

      expect(second.body.meta).toEqual({ total: 9, page: 2, limit: 4, totalPages: 3 });
      expect(second.body.data.map(label)).toEqual([
        'ASSESSMENT SCORE_CHANGE',
        'ACCESS ACCESS_STUDENT_LIST',
        'ACCESS ACCESS_ASSESSMENT_VIEW',
        'ASSESSMENT ASSESSMENT_START',
      ]);
      expect(third.body.meta).toEqual({ total: 9, page: 3, limit: 4, totalPages: 3 });
      expect(third.body.data.map(label)).toEqual(['ACCESS ACCESS_STUDENT_VIEW']);
    });

    it('should deliver an empty page past the last one', async () => {
      const response = await read(`source=ALL&${WINDOW}&limit=4&page=4`).expect(200);

      expect(response.body).toEqual({
        data: [],
        meta: { total: 9, page: 4, limit: 4, totalPages: 3 },
      });
    });

    it('should keep the order of the entries of one instant from one page to the next', async () => {
      await recordAtOneInstant(PAGED_INSTANT_DAY);
      const sameInstant = `source=ALL&${windowOf(PAGED_INSTANT_DAY)}`;

      const whole = await read(sameInstant).expect(200);
      const first = await read(`${sameInstant}&limit=3`).expect(200);
      const second = await read(`${sameInstant}&limit=3&page=2`).expect(200);

      expect(whole.body.data).toHaveLength(4);
      expect([...first.body.data, ...second.body.data]).toEqual(whole.body.data);
    });

    // The caller tells by the total that the pages no longer follow one another
    it('should report a smaller total when entries are deleted between two pages', async () => {
      await recordAtOneInstant(DELETED_DAY);
      const paged = `source=ALL&${windowOf(DELETED_DAY)}&limit=2`;

      const first = await read(paged).expect(200);
      await prisma.accessAuditLog.deleteMany({ where: { recordedAt: minute(0, DELETED_DAY) } });
      const second = await read(`${paged}&page=2`).expect(200);

      expect(first.body.meta).toEqual({ total: 4, page: 1, limit: 2, totalPages: 2 });
      expect(second.body).toEqual({
        data: [],
        meta: { total: 2, page: 2, limit: 2, totalPages: 1 },
      });
    });

    it('should record the page that was read and the entries it held', async () => {
      const lastId = await lastEntryId();

      await read(`source=ALL&${WINDOW}&limit=4&page=3`).expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ action: 'EXPORT_AUDIT_LOG', recordCount: 1 });
      expect(detailsOf(entries[0])).toEqual({
        source: 'ALL',
        page: 3,
        limit: 4,
        dateFrom: `${DAY}T00:00:00.000Z`,
        dateTo: `${DAY}T23:59:59.000Z`,
      });
    });
  });

  describe('Thousands of entries in both logs', () => {
    const total = 2 * BULK_ENTRIES;
    const large = `source=ALL&${windowOf(LARGE_DAY)}`;
    const key = (item: CombinedItem) => `${item.source} ${item.id}`;

    beforeAll(async () => {
      await prisma.accessAuditLog.createMany({
        data: Array.from({ length: BULK_ENTRIES }, (_, index) => ({
          actorType: 'USER',
          actorUserId: userIds.EVALUATOR,
          action: 'ACCESS_ASSESSMENT_VIEW',
          origin: 'SERVER',
          context: 'GET /assessments/:id',
          assessmentId,
          recordedAt: minute(index % 700, LARGE_DAY),
        })),
      });
      await prisma.assessmentAuditLog.createMany({
        data: Array.from({ length: BULK_ENTRIES }, (_, index) => ({
          assessmentId,
          action: 'ASSESSMENT_UPDATE',
          changedBy: userIds.EVALUATOR,
          changedAt: minute(index % 900, LARGE_DAY),
        })),
      });
    });

    it('should keep the order across the batches a page is read in', async () => {
      const response = await read(large).expect(200);

      const delivered: CombinedItem[] = response.body.data;
      const sorted = [...delivered].sort(
        (a, b) =>
          Date.parse(b.recordedAt) - Date.parse(a.recordedAt) ||
          a.source.localeCompare(b.source) ||
          b.id - a.id,
      );
      expect(response.body.meta).toEqual({ total, page: 1, limit: MAX_ENTRIES, totalPages: 1 });
      expect(delivered).toHaveLength(total);
      expect(new Set(delivered.map(key)).size).toBe(total);
      expect(delivered.map(key)).toEqual(sorted.map(key));
    });

    it('should page through the entries without repeating or skipping any', async () => {
      const limit = 1500;
      const whole = await read(large).expect(200);
      const lastId = await lastEntryId();

      const pages: CombinedItem[][] = [];
      for (const page of [1, 2, 3]) {
        const response = await read(`${large}&limit=${limit}&page=${page}`).expect(200);
        expect(response.body.meta).toEqual({ total, page, limit, totalPages: 3 });
        pages.push(response.body.data);
      }

      expect(pages.map((page) => page.length)).toEqual([1500, 1500, 1400]);
      expect(pages.flat().map(key)).toEqual(whole.body.data.map(key));
      const reads = await entriesAfter(lastId);
      expect(reads.map((entry) => entry.recordCount)).toEqual([1500, 1500, 1400]);
    });

    it.each([READ_BATCH - 1, READ_BATCH, READ_BATCH + 1])(
      'should page through the entries %i at a time',
      async (limit) => {
        const whole = await read(large).expect(200);

        const pages: CombinedItem[][] = [];
        for (let page = 1; page <= Math.ceil(total / limit); page += 1) {
          const response = await read(`${large}&limit=${limit}&page=${page}`).expect(200);
          pages.push(response.body.data);
        }

        expect(pages.flat().map(key)).toEqual(whole.body.data.map(key));
      },
    );
  });

  describe('A page that starts past the entries located in one query', () => {
    const total = KEY_BATCH + 80;
    const far = `source=ALL&${windowOf(FAR_PAGE_DAY)}`;
    const key = (item: CombinedItem) => `${item.source} ${item.id}`;
    let whole: CombinedItem[];

    beforeAll(async () => {
      await prisma.accessAuditLog.createMany({
        data: Array.from({ length: KEY_BATCH + 50 }, (_, index) => ({
          actorType: 'USER',
          actorUserId: userIds.EVALUATOR,
          action: 'ACCESS_ASSESSMENT_VIEW',
          origin: 'SERVER',
          context: 'GET /assessments/:id',
          assessmentId,
          recordedAt: minute(index % 1400, FAR_PAGE_DAY),
        })),
      });
      await prisma.assessmentAuditLog.createMany({
        data: Array.from({ length: 30 }, (_, index) => ({
          assessmentId,
          action: 'ASSESSMENT_UPDATE',
          changedBy: userIds.EVALUATOR,
          changedAt: minute(index * 40, FAR_PAGE_DAY),
        })),
      });
      whole = (await read(far).expect(200)).body.data;
    });

    it.each([
      [10000, 3],
      [10, 2003],
    ])('should deliver the entries that follow with limit=%i and page=%i', async (limit, page) => {
      const start = (page - 1) * limit;

      const response = await read(`${far}&limit=${limit}&page=${page}`).expect(200);

      expect(whole).toHaveLength(total);
      expect(response.body.meta.total).toBe(total);
      expect(response.body.data.map(key)).toEqual(whole.slice(start, start + limit).map(key));
    });
  });

  describe('Entries recorded with a time finer than a millisecond', () => {
    const total = 2 * (READ_BATCH + 2);
    const fine = `source=ALL&${windowOf(FINE_TIME_DAY)}`;
    const key = (item: CombinedItem) => `${item.source} ${item.id}`;

    // In each log the first query ends among three rows recorded 700 microseconds past a millisecond
    beforeAll(async () => {
      const entry = {
        actorType: 'USER',
        actorUserId: userIds.EVALUATOR,
        action: 'ACCESS_ASSESSMENT_VIEW',
        origin: 'SERVER',
        context: 'GET /assessments/:id',
        assessmentId,
      };
      const change = { assessmentId, action: 'ASSESSMENT_UPDATE', changedBy: userIds.EVALUATOR };
      await prisma.accessAuditLog.createMany({
        data: Array.from({ length: READ_BATCH + 2 }, (_, index) => ({
          ...entry,
          recordedAt: minute(index < READ_BATCH - 1 ? 10 : 5, FINE_TIME_DAY),
        })),
      });
      await prisma.assessmentAuditLog.createMany({
        data: Array.from({ length: READ_BATCH + 2 }, (_, index) => ({
          ...change,
          changedAt: minute(index < READ_BATCH - 1 ? 8 : 3, FINE_TIME_DAY),
        })),
      });
      await prisma.$executeRaw`
        UPDATE access_audit_log SET recorded_at = DATEADD(microsecond, 700, recorded_at)
        WHERE recorded_at = ${minute(5, FINE_TIME_DAY)}`;
      await prisma.$executeRaw`
        UPDATE assessment_audit_log SET changed_at = DATEADD(microsecond, 700, changed_at)
        WHERE changed_at = ${minute(3, FINE_TIME_DAY)}`;
    });

    it('should deliver them all when a query ends among them', async () => {
      const response = await read(fine).expect(200);

      const delivered: CombinedItem[] = response.body.data;
      expect(response.body.meta.total).toBe(total);
      expect(delivered).toHaveLength(total);
      expect(new Set(delivered.map(key)).size).toBe(total);
    });

    it('should deliver them all when a page ends among them', async () => {
      const limit = total - 5;
      const whole = await read(fine).expect(200);

      const first = await read(`${fine}&limit=${limit}`).expect(200);
      const second = await read(`${fine}&limit=${limit}&page=2`).expect(200);

      expect(second.body.data).toHaveLength(5);
      expect([...first.body.data, ...second.body.data].map(key)).toEqual(whole.body.data.map(key));
    });

    it('should deliver them all when their order does not follow their ids', async () => {
      const instant = minute(0, UNEVEN_TIME_DAY);
      await recordAtOneInstant(UNEVEN_TIME_DAY);
      // In each log the row with the lower id is the later one within the millisecond
      await prisma.$executeRaw`
        UPDATE access_audit_log SET recorded_at = DATEADD(microsecond, 900, recorded_at)
        WHERE id = (SELECT MIN(id) FROM access_audit_log WHERE recorded_at = ${instant})`;
      await prisma.$executeRaw`
        UPDATE assessment_audit_log SET changed_at = DATEADD(microsecond, 900, changed_at)
        WHERE id = (SELECT MIN(id) FROM assessment_audit_log WHERE changed_at = ${instant})`;
      const uneven = `source=ALL&${windowOf(UNEVEN_TIME_DAY)}`;

      const whole = await read(uneven).expect(200);
      const pages: CombinedItem[][] = [];
      for (const page of [1, 2, 3, 4]) {
        pages.push((await read(`${uneven}&limit=1&page=${page}`).expect(200)).body.data);
      }

      const delivered: CombinedItem[] = whole.body.data;
      expect(delivered.map((item) => item.source)).toEqual([
        'ACCESS',
        'ACCESS',
        'ASSESSMENT',
        'ASSESSMENT',
      ]);
      expect(delivered[0].id).toBeLessThan(delivered[1].id);
      expect(delivered[2].id).toBeLessThan(delivered[3].id);
      expect(pages.flat().map(key)).toEqual(delivered.map(key));
    });
  });

  describe('Access control', () => {
    it('should deliver the same entries to a machine-to-machine caller', async () => {
      const asAdmin = await read(`source=ALL&${WINDOW}`).expect(200);
      const asClient = await read(`source=ALL&${WINDOW}`, 'CLIENT').expect(200);

      expect(asClient.body).toEqual(asAdmin.body);
    });

    it.each<Role>(['COORDINATOR', 'EVALUATOR'])(
      'should refuse %s and record the denial',
      async (caller) => {
        const lastId = await lastEntryId();

        const response = await read(`source=ALL&${WINDOW}`, caller);

        expect(response.status).toBe(403);
        expect(response.body.data).toBeUndefined();
        const entries = await entriesAfter(lastId, caller);
        expect(entries.map((entry) => entry.action)).toEqual(['ACCESS_DENIED']);
        expect(entries[0].context).toBe('GET /audit/logs');
      },
    );
  });

  describe('Filters', () => {
    it.each([
      [
        'an access audit action',
        'action=ACCESS_ASSESSMENT_VIEW',
        ['ACCESS ACCESS_ASSESSMENT_VIEW', 'ACCESS ACCESS_ASSESSMENT_VIEW'],
      ],
      ['an assessment action', 'action=ASSESSMENT_START', ['ASSESSMENT ASSESSMENT_START']],
      ['an action of neither log', 'action=NOT_AN_ACTION', []],
      ['a repeated action', 'action=SCORE_CHANGE&action=ACCESS_DENIED', []],
      [
        'a user',
        () => `changedBy=${userIds.EVALUATOR}`,
        [
          'ASSESSMENT SCORE_CHANGE',
          'ACCESS ACCESS_ASSESSMENT_VIEW',
          'ASSESSMENT ASSESSMENT_START',
          'ACCESS ACCESS_STUDENT_VIEW',
        ],
      ],
      [
        'an assessment',
        () => `assessmentId=${assessmentId}`,
        ['ASSESSMENT SCORE_CHANGE', 'ACCESS ACCESS_ASSESSMENT_VIEW', 'ASSESSMENT ASSESSMENT_START'],
      ],
      [
        'a student',
        () => `studentId=${studentId}`,
        [
          'ASSESSMENT SCORE_CHANGE',
          'ACCESS ACCESS_ASSESSMENT_VIEW',
          'ASSESSMENT ASSESSMENT_START',
          'ACCESS ACCESS_STUDENT_VIEW',
        ],
      ],
      [
        'another student',
        () => `studentId=${otherStudentId}`,
        ['ASSESSMENT ASSESSMENT_COMPLETE', 'ACCESS ACCESS_ASSESSMENT_VIEW'],
      ],
      ['a student and a user', () => `studentId=${studentId}&changedBy=${userIds.COORDINATOR}`, []],
    ])('should filter by %s', async (_name, filter, entries) => {
      const query = typeof filter === 'function' ? filter() : filter;

      const response = await read(`source=ALL&${query}&${WINDOW}`).expect(200);

      expect(response.body.data.map(label)).toEqual(entries);
      expect(response.body.meta.total).toBe(entries.length);
    });

    it('should include the entries recorded at both ends of a date range', async () => {
      const response = await read(
        `source=ALL&dateFrom=${DAY}T00:04:00.000Z&dateTo=${DAY}T00:06:00.000Z`,
      ).expect(200);

      expect(response.body.data.map(label)).toEqual([
        'ASSESSMENT ASSESSMENT_COMPLETE',
        'ACCESS ACCESS_ASSESSMENT_VIEW',
        'ACCESS ACCESS_DENIED',
        'ASSESSMENT SCORE_CHANGE',
      ]);
    });

    it('should filter the access audit entries alone by a student and record the filter', async () => {
      const lastId = await lastEntryId();

      const response = await read(`source=ACCESS&studentId=${studentId}&${WINDOW}`).expect(200);

      expect(response.body.data.map((item: CombinedItem) => item.action)).toEqual([
        'ACCESS_ASSESSMENT_VIEW',
        'ACCESS_STUDENT_VIEW',
      ]);
      expect(response.body.meta).toEqual({ total: 2, page: 1, limit: 25, totalPages: 1 });
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ action: 'EXPORT_AUDIT_LOG', studentId, recordCount: 2 });
      expect(detailsOf(entries[0])).toEqual({
        source: 'ACCESS',
        dateFrom: `${DAY}T00:00:00.000Z`,
        dateTo: `${DAY}T23:59:59.000Z`,
      });
    });
  });

  describe('Audit entry of the read', () => {
    it.each([
      ['an assessment action that matched entries', 'SCORE_CHANGE', 'SCORE_CHANGE', 1],
      ['an access audit action', 'ACCESS_DENIED', 'ACCESS_DENIED', 0],
      ['an assessment action written in another case', 'score_change', undefined, 1],
      ['an action of neither log', 'NOT_AN_ACTION', undefined, 0],
    ])(
      'should record the read with its source and filters (%s)',
      async (_name, action, stored, count) => {
        const lastId = await lastEntryId();

        await read(`source=ALL&studentId=${studentId}&action=${action}&${WINDOW}`, 'CLIENT').expect(
          200,
        );

        const entries = await entriesAfter(lastId, 'CLIENT');
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          action: 'EXPORT_AUDIT_LOG',
          origin: 'SERVER',
          actorType: 'CLIENT',
          actorUserId: null,
          context: 'GET /audit/logs',
          studentId,
          assessmentId: null,
          cycleId: null,
          recordCount: count,
        });
        expect(detailsOf(entries[0])).toEqual({
          source: 'ALL',
          ...(stored ? { action: stored } : {}),
          dateFrom: `${DAY}T00:00:00.000Z`,
          dateTo: `${DAY}T23:59:59.000Z`,
        });
      },
    );

    it('should leave a read out of its own response and deliver it to a later one', async () => {
      const lastId = await lastEntryId();
      const ownReads = `source=ALL&action=EXPORT_AUDIT_LOG&changedBy=${userIds.ADMIN}`;

      const first = await read(ownReads).expect(200);

      const [recorded] = await entriesAfter(lastId);
      const idsOf = (body: { data: CombinedItem[] }) => body.data.map((item) => item.id);
      expect(idsOf(first.body)).not.toContain(recorded.id);
      const later = await read(ownReads).expect(200);
      expect(idsOf(later.body)).toContain(recorded.id);
    });

    it('should deliver nothing when the read cannot be recorded', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      jest
        .spyOn(prisma.accessAuditLog, 'create')
        .mockRejectedValueOnce(new Error('Connection lost'));
      const lastId = await lastEntryId();

      const response = await read(`source=ALL&${WINDOW}`);

      expect(response.status).toBe(503);
      expect(response.body).toEqual({
        statusCode: 503,
        message: 'The request could not be completed. Please try again.',
        error: 'AUDIT_LOG_UNAVAILABLE',
      });
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });
  });

  describe('Requests the listing cannot apply', () => {
    it.each([
      ['source=all', 'source must be ACCESS or ALL'],
      ['source=ALL&source=ALL', 'source must be ACCESS or ALL'],
      ['source=ALL&page=0', 'page must be a positive integer'],
      ['source=ALL&page=2abc', 'page must be a positive integer'],
      ['source=ALL&page=1.5', 'page must be a positive integer'],
      ['source=ALL&page=-1', 'page must be a positive integer'],
      ['source=ALL&limit=0', `limit must be between 1 and ${MAX_ENTRIES}`],
      ['source=ALL&limit=1e5', `limit must be between 1 and ${MAX_ENTRIES}`],
      ['source=ALL&limit=5&limit=6', `limit must be between 1 and ${MAX_ENTRIES}`],
      [`source=ALL&limit=${MAX_ENTRIES + 1}`, `limit must be between 1 and ${MAX_ENTRIES}`],
      ['source=ALL&page=30000', 'page is out of range'],
      ['source=ALL&studentId=north', 'studentId must be a positive integer'],
      ['source=ALL&studentId=0', 'studentId must be a positive integer'],
      ['source=ALL&studentId=2147483648', 'studentId must be a positive integer'],
      ['source=ALL&assessmentId=2147483648', 'assessmentId must be a positive integer'],
      ['source=ALL&changedBy=2147483648', 'changedBy must be a positive integer'],
      ['source=ALL&studentId=12abc', 'studentId must be a positive integer'],
      ['source=ALL&assessmentId=1.5', 'assessmentId must be a positive integer'],
      ['source=ALL&changedBy=7&changedBy=9', 'changedBy must be a positive integer'],
      ['source=ALL&dateFrom=north', 'dateFrom and dateTo must be valid dates'],
      ['source=ACCESS&studentId=-1', 'studentId must be a positive integer'],
      ['source=ACCESS&assessmentId=2147483648', 'assessmentId must be a positive integer'],
      ['source=ACCESS&action=SCORE_CHANGE&dateFrom=north', 'action must be an access audit action'],
      ['studentId=1', 'studentId applies with source only'],
    ])('should reject %s and record nothing', async (query, message) => {
      const lastId = await lastEntryId();

      const response = await read(query);

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ message, error: 'Bad Request', statusCode: 400 });
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });
  });

  describe('Entries that cannot be delivered in full', () => {
    // The date window holds six access audit entries and three assessment changes
    it('should interrupt the response when entries are deleted while it is written', async () => {
      jest.spyOn(prisma.accessAuditLog, 'findMany').mockResolvedValueOnce([]);
      const lastId = await lastEntryId();

      const outcome = await read(`source=ALL&${WINDOW}`).then(
        () => 'delivered',
        () => 'interrupted',
      );

      expect(outcome).toBe('interrupted');
      // The read is recorded before the delivery starts
      expect(await entriesAfter(lastId)).toHaveLength(1);
    });

    it('should interrupt the response when it would hold more entries than were counted', async () => {
      const lastId = await lastEntryId();
      jest
        .spyOn(prisma.accessAuditLog, 'aggregate')
        .mockResolvedValueOnce({ _count: 5, _max: { id: lastId } } as never);

      const outcome = await read(`source=ALL&${WINDOW}`).then(
        () => 'delivered',
        () => 'interrupted',
      );

      expect(outcome).toBe('interrupted');
    });

    it('should respond with an error and record nothing when the entries cannot be read', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      jest
        .spyOn(prisma.accessAuditLog, 'findMany')
        .mockRejectedValueOnce(new Error('Connection lost'));
      const lastId = await lastEntryId();

      const response = await read(`source=ALL&${WINDOW}`);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ statusCode: 500, message: 'Internal server error' });
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });
  });

  describe('Listing without source', () => {
    it('should deliver the assessment changes alone, in their usual shape', async () => {
      const response = await read(WINDOW).expect(200);

      expect(response.body.meta).toEqual({ total: 3, page: 1, limit: 25, totalPages: 1 });
      expect(response.body.data.map((item: CombinedItem) => item.action)).toEqual([
        'ASSESSMENT_COMPLETE',
        'SCORE_CHANGE',
        'ASSESSMENT_START',
      ]);
      expect(response.body.data[1]).toEqual({
        id: expect.any(Number),
        assessmentId,
        action: 'SCORE_CHANGE',
        fieldName: 'opiLevelId',
        oldValue: '3',
        newValue: '4',
        changedBy: userIds.EVALUATOR,
        changedAt: `${DAY}T00:04:00.000Z`,
        changer: {
          id: userIds.EVALUATOR,
          firstName: 'Access Audit',
          lastName: 'EVALUATOR',
          email: userEmail('EVALUATOR'),
        },
        assessment: {
          id: assessmentId,
          status: 'NOT_STARTED',
          student: {
            id: studentId,
            firstName: 'Combfirst',
            lastName: 'Comblast',
            studentNumber: 'AA-COMB-001',
          },
        },
      });
    });
  });
});
