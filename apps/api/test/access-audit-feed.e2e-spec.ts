import { Test, TestingModule } from '@nestjs/testing';
import { Logger, ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

type Role = 'ADMIN' | 'COORDINATOR' | 'EVALUATOR';
type Caller = Role | 'CLIENT';

interface FeedItem {
  id: number;
  eventId: string;
  action: string;
  details: Record<string, unknown> | null;
}

const ROLES: Role[] = ['ADMIN', 'COORDINATOR', 'EVALUATOR'];

const userEmail = (role: string) => `access-audit-feed-${role.toLowerCase()}@test.com`;

const CYCLE_NAME = 'Access Audit Feed';
const SCHOOL_CODE = 'AA-FEED-1';
// These records do not exist (the access audit log has no foreign keys)
const ASSESSMENT_ID = 2147480001;
const CLASS_ID = 2147480002;
const RECORDING_ID = 2147480003;

// Fixture entries use a past date so they never mix with other activity
const DAY = '2020-03-01';
const WINDOW = `dateFrom=${DAY}T00:00:00.000Z&dateTo=${DAY}T23:59:59.000Z`;
const minute = (index: number) => new Date(Date.parse(`${DAY}T00:00:00.000Z`) + index * 60_000);

describe('Access audit entries in the audit log listing (e2e)', () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;

  const clientSubject = 'access-audit-feed@clients';
  // Unsigned token: mock auth only reads the claims
  const mockClientToken = [{ alg: 'none' }, { sub: clientSubject, gty: 'client-credentials' }, {}]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');

  const userIds = {} as Record<Role, number>;
  let cycleId: number;
  let studentId: number;
  // Actions of the fixture entries, oldest first
  let fixtureActions: string[];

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
          { recordedAt: { gte: minute(0), lt: minute(24 * 60) } },
        ],
      },
    });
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
          externalAuthId: `auth0|access-audit-feed-${role.toLowerCase()}`,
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
      data: { schoolCode: SCHOOL_CODE, name: 'Access Audit Feed School' },
    });
    const student = await prisma.student.create({
      data: {
        cycleId,
        schoolId: school.id,
        studentNumber: 'AA-FEED-001',
        firstName: 'Feedfirst',
        lastName: 'Feedlast',
      },
    });
    studentId = student.id;

    const evaluator = { actorType: 'USER', actorUserId: userIds.EVALUATOR };
    const client = { actorType: 'CLIENT', actorSubject: clientSubject };
    const entries: Omit<Prisma.AccessAuditLogCreateManyInput, 'origin' | 'recordedAt'>[] = [
      {
        ...evaluator,
        action: 'ACCESS_STUDENT_VIEW',
        context: 'GET /admin/students/:id',
        studentId,
        cycleId,
      },
      {
        ...evaluator,
        action: 'ACCESS_ASSESSMENT_VIEW',
        context: 'GET /assessments/:id',
        assessmentId: ASSESSMENT_ID,
        studentId,
        cycleId,
      },
      {
        actorType: 'USER',
        actorUserId: userIds.COORDINATOR,
        action: 'ACCESS_STUDENT_LIST',
        context: 'GET /evaluator/classes/:classId/students',
        classId: CLASS_ID,
        cycleId,
        recordCount: 2,
        details: '{"automatic":true}',
      },
      {
        ...evaluator,
        action: 'ACCESS_STUDENT_SEARCH',
        context: 'CLASS_STUDENTS',
        classId: CLASS_ID,
        cycleId,
        recordCount: 0,
      },
      {
        ...client,
        action: 'ACCESS_DENIED',
        context: 'GET /admin/students',
        details: '{"reason":"FORBIDDEN"}',
      },
      {
        ...evaluator,
        action: 'ACCESS_RECORDING_FILE_SERVED',
        context: 'GET /assessments/:assessmentId/audio/:storageKey/download',
        recordingId: RECORDING_ID,
        assessmentId: ASSESSMENT_ID,
        studentId,
        cycleId,
      },
      {
        ...client,
        action: 'EXPORT_RESULTS',
        context: 'GET /reports/export/csv',
        cycleId,
        recordCount: 12,
        details: '{"format":"CSV"}',
      },
      {
        actorType: 'USER',
        actorUserId: userIds.ADMIN,
        action: 'EXPORT_AUDIT_LOG',
        context: 'GET /audit/logs',
        recordCount: 25,
      },
    ];
    fixtureActions = entries.map((entry) => entry.action);
    await prisma.accessAuditLog.createMany({
      data: entries.map((entry, index) => ({
        ...entry,
        origin: entry.action === 'ACCESS_STUDENT_SEARCH' ? 'BROWSER' : 'SERVER',
        clientOccurredAt: entry.action === 'ACCESS_STUDENT_SEARCH' ? minute(index) : null,
        recordedAt: minute(index),
      })),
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
    it('should deliver the entries of every kind, newest first', async () => {
      const response = await read(`source=ACCESS&${WINDOW}`).expect(200);

      expect(response.body.meta).toEqual({ total: 8, page: 1, limit: 25, totalPages: 1 });
      expect(response.body.data.map((item: FeedItem) => item.action)).toEqual(
        [...fixtureActions].reverse(),
      );
    });

    it('should deliver the identifiers, the student number and the acting user', async () => {
      const response = await read(`source=ACCESS&action=ACCESS_STUDENT_VIEW&${WINDOW}`).expect(200);

      expect(response.body.data).toEqual([
        {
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
          studentNumber: 'AA-FEED-001',
          assessmentId: null,
          classId: null,
          recordingId: null,
          cycleId,
          recordCount: null,
          details: null,
        },
      ]);
    });

    it('should deliver a machine-to-machine actor by its subject, without a user', async () => {
      const response = await read(`source=ACCESS&action=ACCESS_DENIED&${WINDOW}`).expect(200);

      expect(response.body.data).toHaveLength(1);
      expect(response.body.data[0]).toMatchObject({
        actorType: 'CLIENT',
        actorUserId: null,
        actorSubject: clientSubject,
        user: null,
        studentId: null,
        studentNumber: null,
        assessmentId: null,
        details: { reason: 'FORBIDDEN' },
      });
    });

    it('should deliver a search without results with a count of zero', async () => {
      const response = await read(`source=ACCESS&action=ACCESS_STUDENT_SEARCH&${WINDOW}`).expect(
        200,
      );

      expect(response.body.data).toHaveLength(1);
      expect(response.body.data[0]).toMatchObject({
        origin: 'BROWSER',
        context: 'CLASS_STUDENTS',
        classId: CLASS_ID,
        recordCount: 0,
        clientOccurredAt: `${DAY}T00:03:00.000Z`,
      });
    });

    it('should not deliver student names', async () => {
      const response = await read(`source=ACCESS&${WINDOW}`).expect(200);

      const delivered = JSON.stringify(response.body);
      expect(delivered).toContain('AA-FEED-001');
      expect(delivered).not.toContain('Feedfirst');
      expect(delivered).not.toContain('Feedlast');
    });
  });

  describe('Access control', () => {
    it('should deliver the same entries to a machine-to-machine caller', async () => {
      const asAdmin = await read(`source=ACCESS&${WINDOW}`).expect(200);
      const asClient = await read(`source=ACCESS&${WINDOW}`, 'CLIENT').expect(200);

      expect(asClient.body).toEqual(asAdmin.body);
    });

    it.each<Role>(['COORDINATOR', 'EVALUATOR'])(
      'should refuse %s and record the denial',
      async (caller) => {
        const lastId = await lastEntryId();

        const response = await read(`source=ACCESS&${WINDOW}`, caller);

        expect(response.status).toBe(403);
        expect(response.body.data).toBeUndefined();
        const entries = await entriesAfter(lastId, caller);
        expect(entries.map((entry) => entry.action)).toEqual(['ACCESS_DENIED']);
        expect(entries[0].context).toBe('GET /audit/logs');
      },
    );
  });

  describe('Filters and paging', () => {
    it.each([
      ['an action', 'action=EXPORT_RESULTS', ['EXPORT_RESULTS']],
      [
        'a user',
        () => `changedBy=${userIds.EVALUATOR}`,
        [
          'ACCESS_RECORDING_FILE_SERVED',
          'ACCESS_STUDENT_SEARCH',
          'ACCESS_ASSESSMENT_VIEW',
          'ACCESS_STUDENT_VIEW',
        ],
      ],
      [
        'an assessment',
        `assessmentId=${ASSESSMENT_ID}`,
        ['ACCESS_RECORDING_FILE_SERVED', 'ACCESS_ASSESSMENT_VIEW'],
      ],
    ])('should filter by %s', async (_name, filter, actions) => {
      const query = typeof filter === 'function' ? filter() : filter;

      const response = await read(`source=ACCESS&${query}&${WINDOW}`).expect(200);

      expect(response.body.data.map((item: FeedItem) => item.action)).toEqual(actions);
      expect(response.body.meta.total).toBe(actions.length);
    });

    it('should include the entries recorded at both ends of a date range', async () => {
      const response = await read(
        `source=ACCESS&dateFrom=${DAY}T00:01:00.000Z&dateTo=${DAY}T00:03:00.000Z`,
      ).expect(200);

      expect(response.body.data.map((item: FeedItem) => item.action)).toEqual([
        'ACCESS_STUDENT_SEARCH',
        'ACCESS_STUDENT_LIST',
        'ACCESS_ASSESSMENT_VIEW',
      ]);
    });

    it('should page through the entries without repeating or skipping any', async () => {
      const pages = [];
      for (const page of [1, 2, 3]) {
        const response = await read(`source=ACCESS&limit=3&page=${page}&${WINDOW}`).expect(200);
        expect(response.body.meta).toEqual({ total: 8, page, limit: 3, totalPages: 3 });
        pages.push(response.body.data as FeedItem[]);
      }

      expect(pages.map((page) => page.length)).toEqual([3, 3, 2]);
      expect(pages.flat().map((item) => item.action)).toEqual([...fixtureActions].reverse());
      expect(new Set(pages.flat().map((item) => item.eventId)).size).toBe(8);
    });

    it('should deliver the reads of a bounded extraction to a later one', async () => {
      const lastId = await lastEntryId();

      // Each read is recorded after dateTo, so the pages do not shift
      for (const page of [1, 2, 3]) {
        const response = await read(`source=ACCESS&limit=3&page=${page}&${WINDOW}`).expect(200);
        expect(response.body.meta.total).toBe(8);
      }

      const reads = await entriesAfter(lastId);
      expect(reads.map((entry) => entry.action)).toEqual(Array(3).fill('EXPORT_AUDIT_LOG'));
      const later = await read(
        `source=ACCESS&action=EXPORT_AUDIT_LOG&changedBy=${userIds.ADMIN}&limit=1000` +
          `&dateFrom=${reads[0].recordedAt.toISOString()}`,
      ).expect(200);
      const deliveredIds = later.body.data.map((item: FeedItem) => item.id);
      expect(deliveredIds).toEqual(expect.arrayContaining(reads.map((entry) => entry.id)));
    });
  });

  describe('Audit entry of the read', () => {
    it('should record the read with its source, filters and paging', async () => {
      const lastId = await lastEntryId();

      await read(`source=ACCESS&action=ACCESS_DENIED&limit=5&${WINDOW}`, 'CLIENT').expect(200);

      const entries = await entriesAfter(lastId, 'CLIENT');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'EXPORT_AUDIT_LOG',
        origin: 'SERVER',
        actorType: 'CLIENT',
        actorUserId: null,
        context: 'GET /audit/logs',
        assessmentId: null,
        cycleId: null,
        recordCount: 1,
      });
      expect(detailsOf(entries[0])).toEqual({
        source: 'ACCESS',
        action: 'ACCESS_DENIED',
        limit: 5,
        dateFrom: `${DAY}T00:00:00.000Z`,
        dateTo: `${DAY}T23:59:59.000Z`,
      });
    });

    it('should deliver nothing when the read cannot be recorded', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      jest
        .spyOn(prisma.accessAuditLog, 'create')
        .mockRejectedValueOnce(new Error('Connection lost'));
      const lastId = await lastEntryId();

      const response = await read(`source=ACCESS&${WINDOW}`);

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
      ['source=access', 'source must be ACCESS or ALL'],
      ['source=ACCESS&source=ACCESS', 'source must be ACCESS or ALL'],
      ['source=ACCESS&limit=1001', 'limit must be between 1 and 1000'],
      ['source=ACCESS&limit=0', 'limit must be between 1 and 1000'],
      ['source=ACCESS&page=0', 'page must be a positive integer'],
      ['source=ACCESS&page=2147485&limit=1000', 'page is out of range'],
      ['source=ACCESS&page=99999999999999999999', 'page is out of range'],
      ['source=ACCESS&action=SCORE_CHANGE', 'action must be an access audit action'],
      [
        'source=ACCESS&action=ACCESS_DENIED&action=EXPORT_RESULTS',
        'action must be an access audit action',
      ],
      ['source=ACCESS&dateFrom=north', 'dateFrom and dateTo must be valid dates'],
      ['source=ACCESS&dateFrom=0000-01-01T00:00:00Z', 'dateFrom and dateTo must be valid dates'],
      ['source=ACCESS&dateTo=%2B010000-01-01T00:00:00Z', 'dateFrom and dateTo must be valid dates'],
      ['source=ACCESS&changedBy=north', 'changedBy must be a positive integer'],
      ['source=ACCESS&assessmentId=-1', 'assessmentId must be a positive integer'],
      ['source=ACCESS&assessmentId=1e3', 'assessmentId must be a positive integer'],
      ['source=ACCESS&page=1.5', 'page must be a positive integer'],
      ['source=ACCESS&limit=10abc', 'limit must be between 1 and 1000'],
    ])('should reject %s and record nothing', async (query, message) => {
      const lastId = await lastEntryId();

      const response = await read(query);

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ message, error: 'Bad Request', statusCode: 400 });
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });
  });

  describe('Listing without source', () => {
    it.each(['', 'source=&'])(
      'should deliver the assessment changes only (%s)',
      async (parameter) => {
        const lastId = await lastEntryId();

        const response = await read(`${parameter}${WINDOW}`).expect(200);

        expect(response.body).toEqual({
          data: [],
          meta: { total: 0, page: 1, limit: 25, totalPages: 0 },
        });
        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expect(detailsOf(entries[0]).source).toBeUndefined();
      },
    );
  });
});
