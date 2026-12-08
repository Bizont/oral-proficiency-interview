import { Test, TestingModule } from '@nestjs/testing';
import { Logger, ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import multipart from '@fastify/multipart';
import { AccessAuditLog } from '@prisma/client';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { MockAuthGuard } from '../src/common/guards/mock-auth.guard';

type Caller = 'ADMIN' | 'COORDINATOR' | 'EVALUATOR' | 'CLIENT';

const CALLERS: Caller[] = ['ADMIN', 'COORDINATOR', 'EVALUATOR', 'CLIENT'];

const userEmail = (role: string) => `access-audit-${role.toLowerCase()}@test.com`;

const ACTIVE_CYCLE_NAME = 'Access Audit Routes';
const CLOSED_CYCLE_NAME = 'Access Audit Routes Closed';

interface RouteCase {
  /** Method and route template, as stored in the entry context. */
  route: string;
  /** Request path with the fixture ids filled in. */
  path: () => string;
  body?: object;
  /** Callers the route authorizes. The others are rejected with 403. */
  allowed: Caller[];
  /** Columns expected in the stored entry, besides the actor and the context. */
  entry: (caller: Caller) => Partial<AccessAuditLog>;
  /** The route serves the recording of the fixture assessment. */
  needsRecording?: boolean;
}

describe('Access audit log on student data routes (e2e)', () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;

  const clientSubject = 'access-audit-routes@clients';
  // Unsigned placeholder: mock authentication only reads the claims.
  const mockClientToken = [{ alg: 'none' }, { sub: clientSubject, gty: 'client-credentials' }, {}]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');

  const recordingFile = Buffer.from('audio');

  const userIds = {} as Record<Exclude<Caller, 'CLIENT'>, number>;
  let previouslyActiveCycleIds: number[] = [];
  let cycleId: number;
  let schoolId: number;
  let emptySchoolId: number;
  let classId: number;
  let studentId: number;
  let classmateId: number;
  const studentIds: number[] = [];
  let assessmentId: number;
  // A recording of the assessment, with its file in the audio storage.
  let recordingId: number;
  let storageKey: string;
  // A class with one student in a cycle that is not the active one.
  let closedCycleId: number;
  let closedClassId: number;
  let closedStudentId: number;

  /** Rows of the evaluator lists, which only cover the caller's own classes. */
  const ownClassRows = (caller: Caller) => (caller === 'EVALUATOR' ? 2 : 0);

  const routes: RouteCase[] = [
    {
      route: 'GET /admin/students',
      path: () => `/admin/students?cycleId=${cycleId}`,
      allowed: ['ADMIN'],
      entry: () => ({ action: 'ACCESS_STUDENT_LIST', cycleId, recordCount: studentIds.length }),
    },
    {
      route: 'GET /admin/students/:id',
      path: () => `/admin/students/${studentId}`,
      allowed: ['ADMIN'],
      entry: () => ({ action: 'ACCESS_STUDENT_VIEW', studentId, cycleId }),
    },
    {
      route: 'PATCH /admin/students/:id',
      path: () => `/admin/students/${studentId}`,
      allowed: ['ADMIN'],
      entry: () => ({ action: 'ACCESS_STUDENT_VIEW', studentId, cycleId }),
    },
    {
      route: 'PATCH /admin/students/:id/enrollment',
      path: () => `/admin/students/${studentId}/enrollment`,
      allowed: ['ADMIN'],
      entry: () => ({ action: 'ACCESS_STUDENT_VIEW', studentId, cycleId }),
    },
    {
      route: 'GET /admin/students/:id/edit-history',
      path: () => `/admin/students/${studentId}/edit-history`,
      allowed: ['ADMIN'],
      entry: () => ({ action: 'ACCESS_STUDENT_VIEW', studentId, cycleId }),
    },
    {
      route: 'GET /assessments/:id',
      path: () => `/assessments/${assessmentId}`,
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR'],
      entry: () => ({ action: 'ACCESS_ASSESSMENT_VIEW', assessmentId, studentId, cycleId }),
    },
    {
      route: 'PATCH /assessments/:id',
      path: () => `/assessments/${assessmentId}`,
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR'],
      entry: () => ({ action: 'ACCESS_ASSESSMENT_VIEW', assessmentId, studentId, cycleId }),
    },
    {
      route: 'GET /assessments/:assessmentId/audio',
      path: () => `/assessments/${assessmentId}/audio`,
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR'],
      entry: () => ({ action: 'ACCESS_ASSESSMENT_VIEW', assessmentId, studentId, cycleId }),
    },
    {
      route: 'GET /audit/assessments/:id',
      path: () => `/audit/assessments/${assessmentId}`,
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR', 'CLIENT'],
      entry: () => ({ action: 'ACCESS_ASSESSMENT_VIEW', assessmentId, studentId, cycleId }),
    },
    {
      route: 'GET /evaluator/dashboard',
      path: () => '/evaluator/dashboard',
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR'],
      entry: (caller) => ({
        action: 'ACCESS_STUDENT_LIST',
        cycleId,
        recordCount: ownClassRows(caller),
      }),
    },
    {
      route: 'GET /evaluator/assignments',
      path: () => '/evaluator/assignments',
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR'],
      entry: (caller) => ({
        action: 'ACCESS_STUDENT_LIST',
        cycleId,
        recordCount: ownClassRows(caller),
      }),
    },
    {
      route: 'GET /evaluator/class-view',
      path: () => '/evaluator/class-view',
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR'],
      // Coordinators and admins get every class of the cycle, one page at a time.
      entry: (caller) => ({
        action: 'ACCESS_STUDENT_LIST',
        cycleId,
        recordCount: 2,
        details: caller === 'EVALUATOR' ? null : JSON.stringify({ page: 1, pageSize: 25 }),
      }),
    },
    {
      route: 'GET /evaluator/classes/:classId/students',
      path: () => `/evaluator/classes/${classId}/students`,
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR'],
      entry: () => ({ action: 'ACCESS_STUDENT_LIST', classId, cycleId, recordCount: 2 }),
    },
    {
      route: 'GET /classes/:id/summary',
      path: () => `/classes/${classId}/summary`,
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR', 'CLIENT'],
      entry: () => ({ action: 'ACCESS_STUDENT_LIST', classId, cycleId, recordCount: 2 }),
    },
    {
      route: 'GET /classes/:id/submission-status',
      path: () => `/classes/${classId}/submission-status`,
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR', 'CLIENT'],
      entry: () => ({ action: 'ACCESS_STUDENT_LIST', classId, cycleId, recordCount: 1 }),
    },
    {
      route: 'GET /classes/:id/needs-review',
      path: () => `/classes/${cycleId}/needs-review`,
      allowed: ['ADMIN', 'COORDINATOR'],
      entry: () => ({ action: 'ACCESS_STUDENT_LIST', cycleId, recordCount: 1 }),
    },
    {
      route: 'GET /admin/dashboard/verification',
      path: () => '/admin/dashboard/verification',
      allowed: ['ADMIN', 'COORDINATOR'],
      entry: () => ({ action: 'ACCESS_STUDENT_LIST', cycleId, recordCount: 2 }),
    },
    {
      route: 'GET /admin/dashboard/stats',
      path: () => '/admin/dashboard/stats',
      allowed: ['ADMIN', 'COORDINATOR'],
      entry: () => ({ action: 'ACCESS_STUDENT_LIST', cycleId, recordCount: 1 }),
    },
    {
      route: 'GET /reports/export',
      path: () => `/reports/export?cycleId=${cycleId}`,
      allowed: ['ADMIN', 'CLIENT'],
      entry: () => ({
        action: 'EXPORT_RESULTS',
        cycleId,
        recordCount: 1,
        details: '{"format":"JSON"}',
      }),
    },
    {
      route: 'GET /reports/export/csv',
      path: () => `/reports/export/csv?cycleId=${cycleId}`,
      allowed: ['ADMIN', 'CLIENT'],
      entry: () => ({
        action: 'EXPORT_RESULTS',
        cycleId,
        recordCount: 1,
        details: '{"format":"CSV"}',
      }),
    },
    {
      route: 'GET /reports/progress',
      path: () => `/reports/progress?cycleId=${cycleId}`,
      allowed: ['ADMIN', 'COORDINATOR', 'CLIENT'],
      entry: () => ({
        action: 'EXPORT_PROGRESS',
        cycleId,
        recordCount: 1,
        details: '{"format":"JSON"}',
      }),
    },
    {
      route: 'GET /reports/progress/csv',
      path: () => `/reports/progress/csv?cycleId=${cycleId}`,
      allowed: ['ADMIN', 'COORDINATOR', 'CLIENT'],
      entry: () => ({
        action: 'EXPORT_PROGRESS',
        cycleId,
        recordCount: 1,
        details: '{"format":"CSV"}',
      }),
    },
    {
      route: 'GET /audit/logs',
      path: () => `/audit/logs?assessmentId=${assessmentId}`,
      allowed: ['ADMIN', 'CLIENT'],
      entry: () => ({ action: 'EXPORT_AUDIT_LOG', assessmentId, recordCount: 1 }),
    },
    {
      route: 'GET /audit/system',
      path: () => '/audit/system',
      allowed: ['ADMIN', 'CLIENT'],
      // The history also holds rows that do not belong to this suite.
      entry: () => ({ action: 'EXPORT_AUDIT_LOG', recordCount: expect.any(Number) }),
    },
    {
      route: 'GET /assessments/:assessmentId/audio/:storageKey/download',
      path: () => `/assessments/${assessmentId}/audio/${encodeURIComponent(storageKey)}/download`,
      allowed: ['ADMIN', 'COORDINATOR', 'EVALUATOR'],
      needsRecording: true,
      entry: () => ({
        action: 'ACCESS_RECORDING_FILE_SERVED',
        recordingId,
        assessmentId,
        studentId,
        cycleId,
      }),
    },
  ];

  const send = (route: string, path: string, caller: Caller, body: object = {}) => {
    const method = route.split(' ')[0].toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
    const pending = request(app.getHttpServer())[method](`/api/v1${path}`);
    if (method !== 'get' && method !== 'delete') {
      pending.send(body);
    }

    return caller === 'CLIENT'
      ? pending.set('Authorization', `Bearer ${mockClientToken}`)
      : pending.set('X-Mock-User-Id', String(userIds[caller]));
  };

  /** Uploads a recording of the fixture assessment. Its file goes to the audio storage. */
  const addRecording = async () => {
    const upload = await request(app.getHttpServer())
      .post(`/api/v1/assessments/${assessmentId}/audio`)
      .set('X-Mock-User-Id', String(userIds.EVALUATOR))
      .attach('file', recordingFile, { filename: 'sample.mp3', contentType: 'audio/mpeg' })
      .expect(201);
    recordingId = upload.body.id;
    storageKey = upload.body.storageKey;
  };

  /** Removing the recording through the API also removes its file from the audio storage. */
  const removeRecording = async () => {
    await send(
      'DELETE /assessments/:assessmentId/audio/:recordingId',
      `/assessments/${assessmentId}/audio/${recordingId}`,
      'EVALUATOR',
    ).expect(200);
  };

  const expectedActor = (caller: Caller): Partial<AccessAuditLog> =>
    caller === 'CLIENT'
      ? { actorType: 'CLIENT', actorUserId: null, actorSubject: clientSubject }
      : { actorType: 'USER', actorUserId: userIds[caller], actorSubject: null };

  const lastEntryId = async () =>
    (await prisma.accessAuditLog.aggregate({ _max: { id: true } }))._max.id ?? 0;

  const detailsOf = (entry: AccessAuditLog) => JSON.parse(entry.details as string);

  /** Entries written for this suite's callers after the given entry. */
  const entriesAfter = (entryId: number) =>
    prisma.accessAuditLog.findMany({
      where: {
        id: { gt: entryId },
        OR: [{ actorUserId: { in: Object.values(userIds) } }, { actorSubject: clientSubject }],
      },
      orderBy: { id: 'asc' },
    });

  const createUser = async (role: Exclude<Caller, 'CLIENT'>) => {
    const { id: roleId } = await prisma.role.upsert({
      where: { name: role },
      update: {},
      create: { name: role },
    });
    const user = await prisma.user.create({
      data: {
        email: userEmail(role),
        externalAuthId: `auth0|access-audit-${role.toLowerCase()}`,
        firstName: 'Access Audit',
        lastName: role,
        userRoles: { create: { roleId } },
      },
    });
    userIds[role] = user.id;
  };

  const createStudent = async (studentNumber: string) => {
    const student = await prisma.student.create({
      data: { cycleId, schoolId, studentNumber, firstName: 'Access', lastName: studentNumber },
    });
    studentIds.push(student.id);
    return student.id;
  };

  /** Removes what this suite creates, including leftovers of an interrupted run. */
  const removeFixtures = async () => {
    const ownUsers = await prisma.user.findMany({
      where: { email: { in: CALLERS.map(userEmail) } },
      select: { id: true },
    });
    const ownUserIds = ownUsers.map((user) => user.id);
    const ownSchools = { schoolCode: { in: ['AA-ROUTES-1', 'AA-ROUTES-2'] } };

    await prisma.accessAuditLog.deleteMany({
      where: { OR: [{ actorUserId: { in: ownUserIds } }, { actorSubject: clientSubject }] },
    });
    await prisma.manualEditAuditLog.deleteMany({ where: { changedBy: { in: ownUserIds } } });
    // Removing an assessment also removes its scores, notes and change history.
    await prisma.assessment.deleteMany({ where: { student: { school: ownSchools } } });
    await prisma.evaluatorAssignment.deleteMany({ where: { class: { school: ownSchools } } });
    await prisma.classStudent.deleteMany({ where: { class: { school: ownSchools } } });
    await prisma.class.deleteMany({ where: { school: ownSchools } });
    await prisma.student.deleteMany({ where: { school: ownSchools } });
    await prisma.school.deleteMany({ where: ownSchools });
    await prisma.assessmentCycle.deleteMany({
      where: { name: { in: [ACTIVE_CYCLE_NAME, CLOSED_CYCLE_NAME] } },
    });
    await prisma.user.deleteMany({ where: { id: { in: ownUserIds } } });
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    // Denied requests are recorded with the route matched by Fastify, the adapter the API runs on.
    app = moduleFixture.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.register(multipart);
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.setGlobalPrefix('api/v1');
    prisma = app.get<PrismaService>(PrismaService);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    await removeFixtures();
    await createUser('ADMIN');
    await createUser('COORDINATOR');
    await createUser('EVALUATOR');

    // The routes read the active cycle, so this suite's cycle is the only active one while it runs.
    const activeCycles = await prisma.assessmentCycle.findMany({ where: { isActive: true } });
    previouslyActiveCycleIds = activeCycles.map((cycle) => cycle.id);
    await prisma.assessmentCycle.updateMany({
      where: { id: { in: previouslyActiveCycleIds } },
      data: { isActive: false },
    });

    const cycle = await prisma.assessmentCycle.create({
      data: {
        name: ACTIVE_CYCLE_NAME,
        year: 2026,
        startsOn: new Date('2026-01-01'),
        endsOn: new Date('2026-12-31'),
        isActive: true,
        dataApprovedAt: new Date(),
        dataApprovedBy: userIds.ADMIN,
      },
    });
    cycleId = cycle.id;

    const school = await prisma.school.create({
      data: { schoolCode: 'AA-ROUTES-1', name: 'Access Audit School' },
    });
    schoolId = school.id;
    const emptySchool = await prisma.school.create({
      data: { schoolCode: 'AA-ROUTES-2', name: 'Access Audit Empty School' },
    });
    emptySchoolId = emptySchool.id;

    const createdClass = await prisma.class.create({
      data: { cycleId, schoolId, classCode: 'AA-ROUTES-CLASS' },
    });
    classId = createdClass.id;

    studentId = await createStudent('AA-ROUTES-001');
    classmateId = await createStudent('AA-ROUTES-002');
    await createStudent('AA-ROUTES-003');
    await prisma.classStudent.createMany({
      data: [
        { classId, studentId },
        { classId, studentId: classmateId },
      ],
    });

    await prisma.evaluatorAssignment.create({
      data: { cycleId, classId, evaluatorId: userIds.EVALUATOR, assignedBy: userIds.ADMIN },
    });
    const assessment = await prisma.assessment.create({
      data: {
        cycleId,
        studentId,
        evaluatorId: userIds.EVALUATOR,
        status: 'IN_PROGRESS',
        needsReview: true,
        startedAt: new Date(),
        auditLogs: {
          create: {
            action: 'ASSESSMENT_START',
            fieldName: 'status',
            oldValue: 'NOT_STARTED',
            newValue: 'IN_PROGRESS',
            changedBy: userIds.EVALUATOR,
          },
        },
      },
    });
    assessmentId = assessment.id;

    const closedCycle = await prisma.assessmentCycle.create({
      data: {
        name: CLOSED_CYCLE_NAME,
        year: 2025,
        startsOn: new Date('2025-01-01'),
        endsOn: new Date('2025-12-31'),
      },
    });
    closedCycleId = closedCycle.id;
    const closedStudent = await prisma.student.create({
      data: {
        cycleId: closedCycleId,
        schoolId,
        studentNumber: 'AA-ROUTES-900',
        firstName: 'Access',
        lastName: 'AA-ROUTES-900',
      },
    });
    closedStudentId = closedStudent.id;
    const closedClass = await prisma.class.create({
      data: {
        cycleId: closedCycleId,
        schoolId,
        classCode: 'AA-ROUTES-CLOSED',
        classStudents: { create: { studentId: closedStudentId } },
      },
    });
    closedClassId = closedClass.id;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await removeFixtures();
    await prisma.assessmentCycle.updateMany({
      where: { id: { in: previouslyActiveCycleIds } },
      data: { isActive: true },
    });
    await app.close();
  });

  describe.each(routes)('$route', ({ route, path, body, allowed, entry, needsRecording }) => {
    if (needsRecording) {
      beforeAll(addRecording);
      afterAll(removeRecording);
    }

    it.each(CALLERS)('should record only an authorized access as %s', async (caller) => {
      const lastId = await lastEntryId();

      const response = await send(route, path(), caller, body);
      const entries = await entriesAfter(lastId);

      if (!allowed.includes(caller)) {
        expect(response.status).toBe(403);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          action: 'ACCESS_DENIED',
          origin: 'SERVER',
          context: route,
          studentId: null,
          assessmentId: null,
          classId: null,
          recordingId: null,
          cycleId: null,
          recordCount: null,
          ...expectedActor(caller),
        });
        expect(detailsOf(entries[0]).reason).toBe('FORBIDDEN');
        return;
      }

      expect(response.status).toBe(200);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        origin: 'SERVER',
        context: route,
        studentId: null,
        assessmentId: null,
        classId: null,
        recordingId: null,
        cycleId: null,
        recordCount: null,
        details: null,
        clientOccurredAt: null,
        ...expectedActor(caller),
        ...entry(caller),
      });
    });

    it('should deliver nothing when the entry cannot be stored', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      jest
        .spyOn(prisma.accessAuditLog, 'create')
        .mockRejectedValueOnce(new Error('Connection lost'));
      const lastId = await lastEntryId();

      const response = await send(route, path(), allowed[0], body);

      expect(response.status).toBe(503);
      expect(response.body).toEqual({
        statusCode: 503,
        message: 'The request could not be completed. Please try again.',
        error: 'AUDIT_LOG_UNAVAILABLE',
      });
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });
  });

  describe('Student lists', () => {
    it('should record an empty list with a count of zero', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /admin/students',
        `/admin/students?cycleId=${cycleId}&schoolId=${emptySchoolId}`,
        'ADMIN',
      );
      const entries = await entriesAfter(lastId);

      expect(response.body).toEqual([]);
      expect(entries).toHaveLength(1);
      expect(entries[0].recordCount).toBe(0);
      expect(JSON.parse(entries[0].details as string)).toEqual({ schoolId: emptySchoolId });
    });

    it.each(['north', '0'])(
      'should leave a filter that is not applied out of the entry (%s)',
      async (ignoredSchoolId) => {
        const lastId = await lastEntryId();

        await send(
          'GET /admin/students',
          `/admin/students?cycleId=${cycleId}&schoolId=${ignoredSchoolId}`,
          'ADMIN',
        );
        const entries = await entriesAfter(lastId);

        expect(entries).toHaveLength(1);
        expect(entries[0].details).toBeNull();
      },
    );
  });

  describe('Student records', () => {
    it('should record nothing when the student does not exist', async () => {
      const lastId = await lastEntryId();

      const response = await send('GET /admin/students/:id', '/admin/students/2147483647', 'ADMIN');

      expect(response.status).toBe(404);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it('should record a view, and no change, for an update that changes nothing', async () => {
      const lastId = await lastEntryId();
      const changesBefore = await prisma.manualEditAuditLog.count({
        where: { entityType: 'STUDENT', entityId: studentId },
      });

      await send('PATCH /admin/students/:id', `/admin/students/${studentId}`, 'ADMIN').expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries.map((entry) => entry.action)).toEqual(['ACCESS_STUDENT_VIEW']);
      expect(
        await prisma.manualEditAuditLog.count({
          where: { entityType: 'STUDENT', entityId: studentId },
        }),
      ).toBe(changesBefore);
    });

    it('should keep the change entry of a real update next to the view', async () => {
      const lastId = await lastEntryId();
      const changesBefore = await prisma.manualEditAuditLog.count({
        where: { entityType: 'STUDENT', entityId: studentId },
      });

      await send('PATCH /admin/students/:id', `/admin/students/${studentId}`, 'ADMIN', {
        grade: 5,
      }).expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries.map((entry) => entry.action)).toEqual(['ACCESS_STUDENT_VIEW']);
      expect(
        await prisma.manualEditAuditLog.count({
          where: { entityType: 'STUDENT', entityId: studentId },
        }),
      ).toBe(changesBefore + 1);
    });
  });

  describe('Assessments', () => {
    const assessmentState = () =>
      prisma.assessment.findUnique({
        where: { id: assessmentId },
        include: { auditLogs: { orderBy: { id: 'asc' } } },
      });

    it('should leave a read assessment and its change history unchanged', async () => {
      const before = await assessmentState();
      const lastId = await lastEntryId();

      await send('GET /assessments/:id', `/assessments/${assessmentId}`, 'ADMIN').expect(200);

      expect(await assessmentState()).toEqual(before);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'ACCESS_ASSESSMENT_VIEW',
        assessmentId,
        studentId,
        cycleId,
      });
    });

    it('should record a view, and no change, for an update with an empty body', async () => {
      const changesBefore = await prisma.assessmentAuditLog.count({ where: { assessmentId } });
      const lastId = await lastEntryId();

      await send('PATCH /assessments/:id', `/assessments/${assessmentId}`, 'EVALUATOR').expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries.map((entry) => entry.action)).toEqual(['ACCESS_ASSESSMENT_VIEW']);
      expect(await prisma.assessmentAuditLog.count({ where: { assessmentId } })).toBe(
        changesBefore,
      );
    });

    it('should record nothing when the assessment does not exist', async () => {
      const lastId = await lastEntryId();

      const response = await send('GET /assessments/:id', '/assessments/2147483647', 'ADMIN');

      expect(response.status).toBe(404);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });
  });

  describe('Automatic refresh', () => {
    it.each([
      ['GET /evaluator/dashboard', () => '/evaluator/dashboard'],
      ['GET /evaluator/classes/:classId/students', () => `/evaluator/classes/${classId}/students`],
    ])('should flag an automatic refresh of %s', async (route, path) => {
      const lastId = await lastEntryId();

      await send(route, `${path()}?refresh=auto`, 'EVALUATOR').expect(200);
      await send(route, path(), 'EVALUATOR').expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(2);
      expect(JSON.parse(entries[0].details as string)).toEqual({ automatic: true });
      expect(entries[1].details).toBeNull();
    });
  });

  describe('List filters', () => {
    it('should store the class view filters and page of a coordinator', async () => {
      const lastId = await lastEntryId();

      await send(
        'GET /evaluator/class-view',
        `/evaluator/class-view?schoolId=${schoolId}&classId=${classId}&page=1&pageSize=10`,
        'COORDINATOR',
      ).expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0].recordCount).toBe(2);
      expect(JSON.parse(entries[0].details as string)).toEqual({
        schoolId,
        classId,
        page: 1,
        pageSize: 10,
      });
    });

    it('should store the class view filters of an evaluator', async () => {
      const lastId = await lastEntryId();

      await send(
        'GET /evaluator/class-view',
        `/evaluator/class-view?schoolId=${schoolId}&classId=${classId}`,
        'EVALUATOR',
      ).expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0].recordCount).toBe(2);
      expect(JSON.parse(entries[0].details as string)).toEqual({ schoolId, classId });
    });

    it('should answer a list for a cycle id that matches no record', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /admin/students',
        '/admin/students?cycleId=99999999999',
        'ADMIN',
      ).expect(200);

      expect(response.body).toEqual([]);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ cycleId: null, recordCount: 0, details: null });
    });

    it.each([
      ['GET /admin/students', '/admin/students?cycleId=2147483646'],
      ['GET /classes/:id/needs-review', '/classes/2147483646/needs-review'],
    ])('should leave out the cycle of %s when the cycle does not exist', async (route, path) => {
      const lastId = await lastEntryId();

      await send(route, path, 'ADMIN').expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ context: route, cycleId: null, recordCount: 0 });
    });

    it('should keep the cycle of a list that came back empty', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /admin/students',
        `/admin/students?cycleId=${cycleId}&schoolId=2147483647`,
        'ADMIN',
      ).expect(200);

      expect(response.body).toEqual([]);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ cycleId, recordCount: 0 });
    });

    it('should store only the numeric verification filters', async () => {
      const programId = 2147483647;
      const lastId = await lastEntryId();

      const response = await send(
        'GET /admin/dashboard/verification',
        `/admin/dashboard/verification?schoolId=${schoolId}&classId=${classId}` +
          `&evaluatorId=${userIds.EVALUATOR}&programId=${programId}&status=ALL&reEval=NO`,
        'ADMIN',
      ).expect(200);

      const entries = await entriesAfter(lastId);
      expect(response.body.assessments).toEqual([]);
      expect(entries).toHaveLength(1);
      // Without a delivered row there is nothing to take the cycle from.
      expect(entries[0]).toMatchObject({ recordCount: 0, cycleId: null });
      expect(JSON.parse(entries[0].details as string)).toEqual({
        schoolId,
        classId,
        evaluatorId: userIds.EVALUATOR,
        programId,
      });
    });
  });

  describe('Class lists', () => {
    it('should answer 404 and record nothing for a class that does not exist', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /classes/:id/summary',
        '/classes/2147483647/summary',
        'ADMIN',
      );

      expect(response.status).toBe(404);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it('should record one entry, and no student view, for a list of several students', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /evaluator/classes/:classId/students',
        `/evaluator/classes/${classId}/students`,
        'ADMIN',
      ).expect(200);

      const entries = await entriesAfter(lastId);
      expect(response.body.students).toHaveLength(2);
      expect(entries.map((entry) => entry.action)).toEqual(['ACCESS_STUDENT_LIST']);
      expect(entries[0].recordCount).toBe(2);
    });

    it('should record only a denial when the evaluator is not assigned to the class', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /evaluator/classes/:classId/students',
        `/evaluator/classes/${closedClassId}/students`,
        'EVALUATOR',
      );

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        statusCode: 403,
        message: 'You are not assigned to this class',
        error: 'NOT_ASSIGNED',
      });
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'ACCESS_DENIED',
        context: 'GET /evaluator/classes/:classId/students',
        actorUserId: userIds.EVALUATOR,
        classId: null,
        cycleId: null,
      });
      expect(detailsOf(entries[0])).toEqual({ classId: closedClassId, reason: 'NOT_ASSIGNED' });
    });
  });

  describe('Data of another cycle', () => {
    it('should record the cycle of the listed class, not the active one', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /evaluator/classes/:classId/students',
        `/evaluator/classes/${closedClassId}/students`,
        'ADMIN',
      ).expect(200);

      const entries = await entriesAfter(lastId);
      expect(response.body.students).toHaveLength(1);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        classId: closedClassId,
        cycleId: closedCycleId,
        recordCount: 1,
      });
    });

    it('should record the cycle of the opened student, not the active one', async () => {
      const lastId = await lastEntryId();

      await send('GET /admin/students/:id', `/admin/students/${closedStudentId}`, 'ADMIN').expect(
        200,
      );

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ studentId: closedStudentId, cycleId: closedCycleId });
    });
  });

  describe('Denied access', () => {
    const insufficientRole = {
      message: 'Insufficient permissions',
      error: 'Forbidden',
      statusCode: 403,
    };
    const classNotAccessible = {
      statusCode: 403,
      message: 'Class not found or not accessible',
      error: 'NOT_ASSIGNED',
    };

    /** Denials of any caller, including one that could not be identified. */
    const denialCountAfter = (entryId: number) =>
      prisma.accessAuditLog.count({ where: { id: { gt: entryId }, action: 'ACCESS_DENIED' } });

    it('should keep the response of a role denial and record the requested id', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /admin/students/:id',
        `/admin/students/${studentId}`,
        'EVALUATOR',
      );

      expect(response.status).toBe(403);
      expect(response.type).toBe('application/json');
      expect(response.body).toEqual(insufficientRole);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ action: 'ACCESS_DENIED', studentId: null });
      expect(detailsOf(entries[0])).toEqual({ id: studentId, reason: 'FORBIDDEN' });
    });

    it('should record a denied machine-to-machine caller by its token subject', async () => {
      const lastId = await lastEntryId();

      const response = await send('GET /admin/students', '/admin/students', 'CLIENT');

      expect(response.status).toBe(403);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'ACCESS_DENIED',
        context: 'GET /admin/students',
        actorType: 'CLIENT',
        actorUserId: null,
        actorSubject: clientSubject,
      });
    });

    it('should take the actor from the authenticated caller and leave the query out', async () => {
      const lastId = await lastEntryId();

      await send(
        'GET /admin/students',
        `/admin/students?userId=${userIds.ADMIN}&search=north`,
        'EVALUATOR',
      ).expect(403);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        context: 'GET /admin/students',
        actorUserId: userIds.EVALUATOR,
      });
      expect(detailsOf(entries[0])).toEqual({ reason: 'FORBIDDEN' });
    });

    it('should leave a route parameter that is not a number out of the entry', async () => {
      const lastId = await lastEntryId();

      await send('GET /admin/students/:id', '/admin/students/north', 'EVALUATOR').expect(403);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0].context).toBe('GET /admin/students/:id');
      expect(detailsOf(entries[0])).toEqual({ reason: 'FORBIDDEN' });
    });

    it('should record a scope denial', async () => {
      const lastId = await lastEntryId();

      const response = await send('GET /audit/logs', '/audit/logs', 'EVALUATOR');

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        statusCode: 403,
        message: 'Insufficient permissions',
        error: 'FORBIDDEN',
        requiredScopes: ['audit:read'],
      });
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ action: 'ACCESS_DENIED', context: 'GET /audit/logs' });
      expect(detailsOf(entries[0])).toEqual({ reason: 'FORBIDDEN' });
    });

    it('should record a user denied on a machine-to-machine route', async () => {
      const lastId = await lastEntryId();

      const response = await send('PUT /data-warehouse/push', '/data-warehouse/push', 'ADMIN', []);

      expect(response.status).toBe(403);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'ACCESS_DENIED',
        context: 'PUT /data-warehouse/push',
        actorUserId: userIds.ADMIN,
      });
    });

    it('should record an evaluator denied on an assessment of another class', async () => {
      const otherAssessment = await prisma.assessment.create({
        data: {
          cycleId: closedCycleId,
          studentId: closedStudentId,
          evaluatorId: userIds.ADMIN,
          status: 'IN_PROGRESS',
        },
      });
      const lastId = await lastEntryId();

      try {
        const response = await send(
          'GET /assessments/:assessmentId/audio',
          `/assessments/${otherAssessment.id}/audio`,
          'EVALUATOR',
        );

        expect(response.status).toBe(403);
        const entries = await entriesAfter(lastId);
        expect(entries.map((entry) => entry.action)).toEqual(['ACCESS_DENIED']);
        expect(detailsOf(entries[0])).toEqual({
          assessmentId: otherAssessment.id,
          reason: 'FORBIDDEN',
        });
      } finally {
        await prisma.assessment.delete({ where: { id: otherAssessment.id } });
      }
    });

    it.each(['GET', 'POST'])(
      'should record an evaluator denied on the notes of a class not assigned (%s)',
      async (method) => {
        const route = `${method} /evaluator/classes/:classId/notes`;
        const lastId = await lastEntryId();

        const response = await send(
          route,
          `/evaluator/classes/${closedClassId}/notes`,
          'EVALUATOR',
          {
            note: 'Access audit',
          },
        );

        expect(response.status).toBe(403);
        expect(response.body).toEqual(classNotAccessible);
        const entries = await entriesAfter(lastId);
        expect(entries.map((entry) => entry.action)).toEqual(['ACCESS_DENIED']);
        expect(entries[0].context).toBe(route);
        expect(detailsOf(entries[0])).toEqual({ classId: closedClassId, reason: 'NOT_ASSIGNED' });
      },
    );

    it('should record a caller whose account is deactivated', async () => {
      await prisma.user.update({ where: { id: userIds.EVALUATOR }, data: { isActive: false } });
      const lastId = await lastEntryId();

      try {
        const response = await send(
          'GET /evaluator/dashboard',
          '/evaluator/dashboard',
          'EVALUATOR',
        );

        expect(response.status).toBe(403);
        expect(response.body.message).toContain('deactivated');
        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          action: 'ACCESS_DENIED',
          context: 'GET /evaluator/dashboard',
          actorUserId: userIds.EVALUATOR,
        });
        expect(detailsOf(entries[0])).toEqual({ reason: 'FORBIDDEN' });
      } finally {
        await prisma.user.update({ where: { id: userIds.EVALUATOR }, data: { isActive: true } });
      }
    });

    it('should stay denied when the entry cannot be stored', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      jest
        .spyOn(prisma.accessAuditLog, 'create')
        .mockRejectedValueOnce(new Error('Connection lost'));
      const lastId = await lastEntryId();

      const response = await send(
        'GET /admin/students/:id',
        `/admin/students/${studentId}`,
        'EVALUATOR',
      );

      expect(response.status).toBe(403);
      expect(response.body).toEqual(insufficientRole);
      expect(await entriesAfter(lastId)).toHaveLength(0);
      expect(String(logged.mock.calls[0][0])).toContain('ACCESS_DENIED');
    });

    it('should not record a request that carries no authenticated caller', async () => {
      jest.spyOn(MockAuthGuard.prototype, 'canActivate').mockResolvedValueOnce(true);
      const lastId = await lastEntryId();

      const response = await send('GET /admin/students', '/admin/students', 'ADMIN');

      expect(response.status).toBe(403);
      expect(response.body.message).toBe('User not authenticated');
      expect(await denialCountAfter(lastId)).toBe(0);
    });

    it('should not record a request rejected as invalid', async () => {
      const lastId = await lastEntryId();

      await send('GET /admin/students', '/admin/students?cycleId=north', 'ADMIN').expect(400);

      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    describe('Workflow rules answered with 403', () => {
      it.each([
        {
          state: 'not approved yet',
          change: { dataApprovedAt: null },
          message: 'Cycle data has not been approved by an administrator',
        },
        { state: 'not active', change: { isActive: false }, message: 'No active cycle exists' },
      ])('should not record a cycle that is $state', async ({ change, message }) => {
        await prisma.assessmentCycle.update({ where: { id: cycleId }, data: change });
        const lastId = await lastEntryId();

        try {
          const response = await send(
            'GET /evaluator/dashboard',
            '/evaluator/dashboard',
            'EVALUATOR',
          );

          expect(response.status).toBe(403);
          expect(response.body).toEqual({ statusCode: 403, message, error: 'CYCLE_NOT_APPROVED' });
          expect(await entriesAfter(lastId)).toHaveLength(0);
        } finally {
          await prisma.assessmentCycle.update({
            where: { id: cycleId },
            data: { isActive: true, dataApprovedAt: new Date() },
          });
        }
      });

      it('should not record a class left out of the cycle', async () => {
        await prisma.class.update({ where: { id: classId }, data: { isIncluded: false } });
        const lastId = await lastEntryId();

        try {
          const response = await send(
            'GET /evaluator/classes/:classId/students',
            `/evaluator/classes/${classId}/students`,
            'ADMIN',
          );

          expect(response.status).toBe(403);
          expect(response.body).toEqual({
            statusCode: 403,
            message: 'Class is not included in the assessment cycle',
            error: 'CLASS_NOT_INCLUDED',
          });
          expect(await entriesAfter(lastId)).toHaveLength(0);
        } finally {
          await prisma.class.update({ where: { id: classId }, data: { isIncluded: true } });
        }
      });

      it.each(['GET', 'POST'])(
        'should not record the notes of a class that does not exist (%s)',
        async (method) => {
          const lastId = await lastEntryId();

          const response = await send(
            `${method} /evaluator/classes/:classId/notes`,
            '/evaluator/classes/2147483647/notes',
            'ADMIN',
            { note: 'Access audit' },
          );

          expect(response.status).toBe(403);
          expect(response.body).toEqual(classNotAccessible);
          expect(await entriesAfter(lastId)).toHaveLength(0);
        },
      );

      describe('on a completed assessment', () => {
        beforeEach(async () => {
          await prisma.assessment.update({
            where: { id: assessmentId },
            data: { status: 'COMPLETED' },
          });
        });

        afterEach(async () => {
          await prisma.assessment.update({
            where: { id: assessmentId },
            data: { status: 'IN_PROGRESS' },
          });
        });

        it('should not record an audio upload', async () => {
          const lastId = await lastEntryId();

          const response = await request(app.getHttpServer())
            .post(`/api/v1/assessments/${assessmentId}/audio`)
            .set('X-Mock-User-Id', String(userIds.EVALUATOR))
            .attach('file', Buffer.from('audio'), {
              filename: 'sample.webm',
              contentType: 'audio/webm',
            });

          expect(response.status).toBe(403);
          expect(response.body).toEqual({
            message: 'Cannot upload audio to a completed assessment',
            error: 'Forbidden',
            statusCode: 403,
          });
          expect(await entriesAfter(lastId)).toHaveLength(0);
        });

        it('should not record an audio removal', async () => {
          const lastId = await lastEntryId();

          const response = await send(
            'DELETE /assessments/:assessmentId/audio/:recordingId',
            `/assessments/${assessmentId}/audio/2147483647`,
            'EVALUATOR',
          );

          expect(response.status).toBe(403);
          expect(response.body).toEqual({
            message: 'Cannot delete audio from a completed assessment',
            error: 'Forbidden',
            statusCode: 403,
          });
          expect(await entriesAfter(lastId)).toHaveLength(0);
        });
      });
    });
  });

  describe('Report exports', () => {
    it.each([
      ['GET /reports/export', 'EXPORT_RESULTS', 'JSON'],
      ['GET /reports/export/csv', 'EXPORT_RESULTS', 'CSV'],
      ['GET /reports/progress', 'EXPORT_PROGRESS', 'JSON'],
      ['GET /reports/progress/csv', 'EXPORT_PROGRESS', 'CSV'],
    ])('should record the format and the round filter of %s', async (route, action, format) => {
      const lastId = await lastEntryId();

      await send(
        route,
        `${route.split(' ')[1]}?cycleId=${cycleId}&roundId=2147483647`,
        'ADMIN',
      ).expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ action, cycleId, recordCount: 0 });
      expect(detailsOf(entries[0])).toEqual({ format, roundId: 2147483647 });
    });

    it('should leave a round filter that is not a number out of the entry', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /reports/export',
        `/reports/export?cycleId=${cycleId}&roundId=north`,
        'ADMIN',
      ).expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0].recordCount).toBe(response.body.length);
      expect(detailsOf(entries[0])).toEqual({ format: 'JSON' });
    });

    it('should record the cycle of the report when none is requested', async () => {
      const lastId = await lastEntryId();

      await send('GET /reports/export', '/reports/export', 'ADMIN').expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ action: 'EXPORT_RESULTS', cycleId, recordCount: 1 });
    });

    it('should record the cycle of a report of another cycle', async () => {
      const lastId = await lastEntryId();

      await send(
        'GET /reports/progress',
        `/reports/progress?cycleId=${closedCycleId}`,
        'ADMIN',
      ).expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ cycleId: closedCycleId, recordCount: 0 });
    });

    it('should not store the exported rows', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /reports/progress',
        `/reports/progress?cycleId=${cycleId}`,
        'ADMIN',
      ).expect(200);

      expect(JSON.stringify(response.body)).toContain('AA-ROUTES-001');
      expect(JSON.stringify(await entriesAfter(lastId))).not.toContain('AA-ROUTES-001');
    });

    it('should deliver the same rows as CSV and as JSON', async () => {
      const json = await send('GET /reports/export', `/reports/export?cycleId=${cycleId}`, 'ADMIN');
      const csv = await send(
        'GET /reports/export/csv',
        `/reports/export/csv?cycleId=${cycleId}`,
        'ADMIN',
      ).expect(200);

      expect(csv.headers['content-type']).toContain('text/csv');
      expect(csv.text.trim().split('\n')).toHaveLength(json.body.length + 1);
      expect(csv.text).toContain('AA-ROUTES-001');
    });

    it('should record nothing when the cycle does not exist', async () => {
      const lastId = await lastEntryId();

      await send('GET /reports/export', '/reports/export?cycleId=2147483647', 'ADMIN').expect(404);

      expect(await entriesAfter(lastId)).toHaveLength(0);
    });
  });

  describe('Audit log reads', () => {
    it('should record the filters and the paging of the read', async () => {
      const filters = {
        action: 'ASSESSMENT_START',
        changedBy: userIds.EVALUATOR,
        dateFrom: '2026-01-01T00:00:00.000Z',
        dateTo: '2099-01-01T00:00:00.000Z',
        page: 1,
        limit: 5,
      };
      const lastId = await lastEntryId();

      const query = Object.entries(filters)
        .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
        .join('&');
      const response = await send(
        'GET /audit/logs',
        `/audit/logs?assessmentId=${assessmentId}&${query}`,
        'ADMIN',
      ).expect(200);

      expect(response.body.data).toHaveLength(1);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'EXPORT_AUDIT_LOG',
        assessmentId,
        studentId: null,
        cycleId: null,
        recordCount: 1,
      });
      expect(detailsOf(entries[0])).toEqual(filters);
    });

    it('should answer a read filtered by an assessment that no record can have', async () => {
      const lastId = await lastEntryId();

      const response = await send(
        'GET /audit/logs',
        '/audit/logs?assessmentId=99999999999',
        'ADMIN',
      ).expect(200);

      expect(response.body.data).toEqual([]);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ assessmentId: null, recordCount: 0, details: null });
    });

    it.each(['north%20star', 'NORTH_STAR'])(
      'should leave the action filter %s, which is not the action of any entry, out of the entry',
      async (action) => {
        const lastId = await lastEntryId();

        const response = await send(
          'GET /audit/logs',
          `/audit/logs?action=${action}`,
          'ADMIN',
        ).expect(200);

        expect(response.body.data).toHaveLength(0);
        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ recordCount: 0, details: null });
      },
    );

    it.each([
      ['in another case', 'assessment_start'],
      ['followed by spaces', `ASSESSMENT_START${'%20'.repeat(1000)}`],
    ])(
      'should leave the action of the entries written %s out of the entry',
      async (_variant, action) => {
        const lastId = await lastEntryId();

        const response = await send(
          'GET /audit/logs',
          `/audit/logs?assessmentId=${assessmentId}&action=${action}`,
          'ADMIN',
        ).expect(200);

        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          assessmentId,
          recordCount: response.body.data.length,
          details: null,
        });
      },
    );

    it('should record the number of entries of the system history', async () => {
      const lastId = await lastEntryId();

      const response = await send('GET /audit/system', '/audit/system', 'ADMIN').expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        context: 'GET /audit/system',
        recordCount: response.body.length,
        details: null,
      });
    });

    it('should keep the access entries out of the listings that existed', async () => {
      await send('GET /assessments/:id', `/assessments/${assessmentId}`, 'EVALUATOR').expect(200);
      await send('GET /audit/logs', `/audit/logs?assessmentId=${assessmentId}`, 'ADMIN').expect(
        200,
      );
      const changes = await prisma.assessmentAuditLog.findMany({
        where: { assessmentId },
        select: { id: true },
      });
      const changeIds = changes.map((change) => change.id).sort();

      const logs = await send(
        'GET /audit/logs',
        `/audit/logs?assessmentId=${assessmentId}`,
        'ADMIN',
      ).expect(200);
      const history = await send(
        'GET /audit/assessments/:id',
        `/audit/assessments/${assessmentId}`,
        'EVALUATOR',
      ).expect(200);
      const progress = await send(
        'GET /reports/progress',
        `/reports/progress?cycleId=${cycleId}`,
        'ADMIN',
      ).expect(200);
      const system = await send('GET /audit/system', '/audit/system', 'ADMIN').expect(200);

      const idsOf = (rows: { id: number }[]) => rows.map((row) => row.id).sort();
      expect(logs.body.meta.total).toBe(changeIds.length);
      expect(idsOf(logs.body.data)).toEqual(changeIds);
      expect(idsOf(history.body)).toEqual(changeIds);
      expect(progress.body[0].audit_history).toHaveLength(changeIds.length);
      expect(JSON.stringify([logs.body, history.body, progress.body])).not.toContain('ACCESS_');
      expect(
        system.body.every((row: { source: string }) =>
          ['SYSTEM', 'MANUAL_EDIT', 'INGESTION'].includes(row.source),
        ),
      ).toBe(true);
    });
  });

  describe('Recording files', () => {
    beforeAll(addRecording);
    afterAll(removeRecording);

    const download = (key: string) =>
      send(
        'GET /assessments/:assessmentId/audio/:storageKey/download',
        `/assessments/${assessmentId}/audio/${encodeURIComponent(key)}/download`,
        'EVALUATOR',
      );

    it('should deliver the file as before', async () => {
      const response = await download(storageKey).buffer(true).expect(200);

      expect(response.headers['content-type']).toBe('audio/mpeg');
      expect(response.headers['content-disposition']).toBe('inline; filename="sample.mp3"');
      expect(Buffer.compare(response.body, recordingFile)).toBe(0);
    });

    it('should not store the storage key or the file name', async () => {
      const lastId = await lastEntryId();

      await download(storageKey).expect(200);

      const stored = JSON.stringify(await entriesAfter(lastId));
      expect(stored).not.toContain(storageKey);
      expect(stored).not.toContain('sample.mp3');
    });

    it('should record nothing for a recording that does not exist', async () => {
      const lastId = await lastEntryId();

      await download('unknown-key').expect(404);

      expect(await entriesAfter(lastId)).toHaveLength(0);
    });
  });

  describe('Assessment start', () => {
    let startedId: number | undefined;

    // The counts of the other tests do not expect the assessment started here.
    afterEach(async () => {
      if (startedId !== undefined) {
        await prisma.assessment.delete({ where: { id: startedId } });
      }
    });

    it('should keep the start entry and record a view only on a read', async () => {
      const lastId = await lastEntryId();

      const started = await send('POST /assessments/start', '/assessments/start', 'EVALUATOR', {
        studentId: classmateId,
        cycleId,
      }).expect(201);
      startedId = started.body.id as number;

      expect(await entriesAfter(lastId)).toHaveLength(0);
      expect(
        await prisma.assessmentAuditLog.findMany({
          where: { assessmentId: startedId },
          select: { action: true, changedBy: true },
        }),
      ).toEqual([{ action: 'ASSESSMENT_START', changedBy: userIds.EVALUATOR }]);

      await send('GET /assessments/:id', `/assessments/${startedId}`, 'EVALUATOR').expect(200);

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'ACCESS_ASSESSMENT_VIEW',
        context: 'GET /assessments/:id',
        assessmentId: startedId,
        studentId: classmateId,
        cycleId,
      });
    });
  });
});
