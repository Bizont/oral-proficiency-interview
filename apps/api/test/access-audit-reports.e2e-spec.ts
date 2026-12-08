import { Test, TestingModule } from '@nestjs/testing';
import { ExecutionContext, Logger, ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { AccessAuditLog } from '@prisma/client';
import { randomUUID } from 'crypto';
import { of } from 'rxjs';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { MockAuthGuard } from '../src/common/guards/mock-auth.guard';
import { AuditLogInterceptor } from '../src/common/interceptors/audit-log.interceptor';

type Role = 'ADMIN' | 'COORDINATOR' | 'EVALUATOR';
type UserKey = Role | 'OTHER_EVALUATOR';
type Caller = UserKey | 'CLIENT';
type EventReport = Record<string, unknown>;

interface FeedItem {
  eventId: string;
  origin: string;
  recordedAt: string;
  clientOccurredAt: string | null;
  recordingId: number | null;
}

const ROLES: Role[] = ['ADMIN', 'COORDINATOR', 'EVALUATOR'];
const USER_KEYS: UserKey[] = [...ROLES, 'OTHER_EVALUATOR'];

const userEmail = (key: string) =>
  `access-audit-reports-${key.toLowerCase().replace('_', '-')}@test.com`;

const CYCLE_NAME = 'Access Audit Reports';
const SCHOOL_CODE = 'AA-REPORTS-1';
// No record has this id.
const MISSING_ID = 2147480101;
const ROUTE = 'POST /audit/access-events';
const OCCURRED_AT = '2026-11-20T15:30:00.000Z';
const LATER_OCCURRED_AT = '2026-11-20T15:45:00.000Z';
const TYPED_TEXT = 'Typedvalue Northfield';

const eventConflict = {
  statusCode: 409,
  message: 'The event id is already used by a different event.',
  error: 'EVENT_ID_CONFLICT',
};

const notAssigned = {
  statusCode: 403,
  message: 'You are not assigned to this class',
  error: 'NOT_ASSIGNED',
};

const auditLogUnavailable = {
  statusCode: 503,
  message: 'The request could not be completed. Please try again.',
  error: 'AUDIT_LOG_UNAVAILABLE',
};

describe('Access events reported by the web client (e2e)', () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;

  const clientSubject = 'access-audit-reports@clients';
  // Unsigned placeholder: mock authentication only reads the claims.
  const mockClientToken = [{ alg: 'none' }, { sub: clientSubject, gty: 'client-credentials' }, {}]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');

  const userIds = {} as Record<UserKey, number>;
  let cycleId: number;
  let classId: number;
  let otherClassId: number;
  let studentId: number;
  let assessmentId: number;
  // A recording of the suite evaluator's assessment.
  let recordingId: number;
  // A recording of an assessment the suite evaluator has no access to.
  let otherRecordingId: number;

  const report = (body: EventReport, caller: Caller = 'EVALUATOR') => {
    const pending = request(app.getHttpServer()).post('/api/v1/audit/access-events').send(body);

    return caller === 'CLIENT'
      ? pending.set('Authorization', `Bearer ${mockClientToken}`)
      : pending.set('X-Mock-User-Id', String(userIds[caller]));
  };

  const playback = (overrides: EventReport = {}): EventReport => ({
    eventId: randomUUID(),
    action: 'ACCESS_RECORDING_PLAY',
    recordingId,
    occurredAt: OCCURRED_AT,
    ...overrides,
  });

  const search = (overrides: EventReport = {}): EventReport => ({
    eventId: randomUUID(),
    action: 'ACCESS_STUDENT_SEARCH',
    screen: 'CLASS_STUDENTS',
    classId,
    recordCount: 1,
    loadedCount: 2,
    occurredAt: OCCURRED_AT,
    ...overrides,
  });

  const csvExport = (overrides: EventReport = {}): EventReport => ({
    eventId: randomUUID(),
    action: 'EXPORT_CLASS_SUMMARY_CSV',
    classId,
    recordCount: 2,
    occurredAt: OCCURRED_AT,
    ...overrides,
  });

  const printExport = (overrides: EventReport = {}): EventReport => ({
    eventId: randomUUID(),
    action: 'EXPORT_CLASS_SUMMARY_PRINT',
    classId,
    occurredAt: OCCURRED_AT,
    ...overrides,
  });

  const expectedActor = (caller: UserKey): Partial<AccessAuditLog> => ({
    actorType: 'USER',
    actorUserId: userIds[caller],
    actorSubject: null,
  });

  /** Columns of the entry stored for a report of the suite recording. */
  const recordingEntry = (caller: UserKey, action: string): Partial<AccessAuditLog> => ({
    action,
    origin: 'BROWSER',
    ...expectedActor(caller),
    recordingId,
    assessmentId,
    studentId,
    cycleId,
    classId: null,
    context: 'ASSESSMENT_FORM',
    recordCount: null,
    details: null,
  });

  const lastEntryId = async () =>
    (await prisma.accessAuditLog.aggregate({ _max: { id: true } }))._max.id ?? 0;

  /** Entries written for this suite's callers after the given entry. */
  const entriesAfter = (entryId: number) =>
    prisma.accessAuditLog.findMany({
      where: {
        id: { gt: entryId },
        OR: [{ actorUserId: { in: Object.values(userIds) } }, { actorSubject: clientSubject }],
      },
      orderBy: { id: 'asc' },
    });

  const findByEventId = (eventId: string) =>
    prisma.accessAuditLog.findUniqueOrThrow({ where: { eventId } });

  const detailsOf = (entry: AccessAuditLog) => JSON.parse(entry.details as string);

  /** The stored event id is compared without case: the column returns it in upper case. */
  const expectEventId = (entry: AccessAuditLog, eventId: unknown) =>
    expect(entry.eventId.toLowerCase()).toBe(String(eventId).toLowerCase());

  const expectRecordedNow = (entry: AccessAuditLog, startedAt: number) =>
    expect(Math.abs(entry.recordedAt.getTime() - startedAt)).toBeLessThan(60_000);

  const expectNoContent = (response: request.Response) => {
    expect(response.status).toBe(204);
    expect(response.text).toBe('');
  };

  /** Removes what this suite creates, including leftovers of an interrupted run. */
  const removeFixtures = async () => {
    const ownUsers = await prisma.user.findMany({
      where: { email: { in: USER_KEYS.map(userEmail) } },
      select: { id: true },
    });
    const ownUserIds = ownUsers.map((user) => user.id);
    const ownSchool = { schoolCode: SCHOOL_CODE };

    await prisma.accessAuditLog.deleteMany({
      where: { OR: [{ actorUserId: { in: ownUserIds } }, { actorSubject: clientSubject }] },
    });
    // Removing an assessment also removes its recordings and change history.
    await prisma.assessment.deleteMany({ where: { student: { school: ownSchool } } });
    await prisma.evaluatorAssignment.deleteMany({ where: { class: { school: ownSchool } } });
    await prisma.classStudent.deleteMany({ where: { class: { school: ownSchool } } });
    await prisma.class.deleteMany({ where: { school: ownSchool } });
    await prisma.student.deleteMany({ where: { school: ownSchool } });
    await prisma.school.deleteMany({ where: ownSchool });
    await prisma.assessmentCycle.deleteMany({ where: { name: CYCLE_NAME } });
    await prisma.user.deleteMany({ where: { id: { in: ownUserIds } } });
  };

  const createUser = async (key: UserKey) => {
    const role: Role = key === 'OTHER_EVALUATOR' ? 'EVALUATOR' : key;
    const { id: roleId } = await prisma.role.upsert({
      where: { name: role },
      update: {},
      create: { name: role },
    });
    const user = await prisma.user.create({
      data: {
        email: userEmail(key),
        externalAuthId: `auth0|${userEmail(key).split('@')[0]}`,
        firstName: 'Access Audit',
        lastName: key,
        userRoles: { create: { roleId } },
      },
    });
    userIds[key] = user.id;
  };

  /** A student enrolled in a class, with an assessment and one recording row. */
  const createAssessedStudent = async (
    schoolId: number,
    enrolledClassId: number,
    studentNumber: string,
    evaluator: UserKey,
  ) => {
    const student = await prisma.student.create({
      data: { cycleId, schoolId, studentNumber, firstName: 'Access', lastName: studentNumber },
    });
    await prisma.classStudent.create({ data: { classId: enrolledClassId, studentId: student.id } });
    const assessment = await prisma.assessment.create({
      data: {
        cycleId,
        studentId: student.id,
        evaluatorId: userIds[evaluator],
        status: 'IN_PROGRESS',
        startedAt: new Date(),
      },
    });
    const recording = await prisma.audioRecording.create({
      data: {
        assessmentId: assessment.id,
        storageProvider: 'local',
        storageKey: `${studentNumber}.mp3`,
        fileName: `${studentNumber}.mp3`,
        mimeType: 'audio/mpeg',
        fileSizeBytes: BigInt(5),
        uploadedBy: userIds[evaluator],
      },
    });

    return { studentId: student.id, assessmentId: assessment.id, recordingId: recording.id };
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    // Denied requests are recorded with the route matched by Fastify, the adapter the API runs on.
    app = moduleFixture.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.setGlobalPrefix('api/v1');
    prisma = app.get<PrismaService>(PrismaService);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    await removeFixtures();
    for (const key of USER_KEYS) {
      await createUser(key);
    }

    // A cycle that is not the active one: the entries take the cycle of the reported records.
    const cycle = await prisma.assessmentCycle.create({
      data: {
        name: CYCLE_NAME,
        year: 2024,
        startsOn: new Date('2024-01-01'),
        endsOn: new Date('2024-12-31'),
      },
    });
    cycleId = cycle.id;
    const school = await prisma.school.create({
      data: { schoolCode: SCHOOL_CODE, name: 'Access Audit Reports School' },
    });

    const createdClass = await prisma.class.create({
      data: { cycleId, schoolId: school.id, classCode: 'AA-REPORTS-CLASS' },
    });
    classId = createdClass.id;
    const otherClass = await prisma.class.create({
      data: { cycleId, schoolId: school.id, classCode: 'AA-REPORTS-OTHER' },
    });
    otherClassId = otherClass.id;
    await prisma.evaluatorAssignment.createMany({
      data: [
        { cycleId, classId, evaluatorId: userIds.EVALUATOR, assignedBy: userIds.ADMIN },
        {
          cycleId,
          classId: otherClassId,
          evaluatorId: userIds.OTHER_EVALUATOR,
          assignedBy: userIds.ADMIN,
        },
      ],
    });

    const own = await createAssessedStudent(school.id, classId, 'AA-REPORTS-001', 'EVALUATOR');
    studentId = own.studentId;
    assessmentId = own.assessmentId;
    recordingId = own.recordingId;
    const other = await createAssessedStudent(
      school.id,
      otherClassId,
      'AA-REPORTS-002',
      'OTHER_EVALUATOR',
    );
    otherRecordingId = other.recordingId;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await removeFixtures();
    await app.close();
  });

  describe('Recordings', () => {
    it.each(ROLES)('should record a playback reported by %s', async (caller) => {
      const lastId = await lastEntryId();
      const startedAt = Date.now();
      const body = playback();

      const response = await report(body, caller);

      expectNoContent(response);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject(recordingEntry(caller, 'ACCESS_RECORDING_PLAY'));
      expectEventId(entries[0], body.eventId);
      expect(entries[0].clientOccurredAt?.toISOString()).toBe(OCCURRED_AT);
      expectRecordedNow(entries[0], startedAt);
    });

    it.each(ROLES)('should record a download reported by %s', async (caller) => {
      const lastId = await lastEntryId();
      const startedAt = Date.now();
      const body = playback({ action: 'ACCESS_RECORDING_DOWNLOAD' });

      const response = await report(body, caller);

      expectNoContent(response);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject(recordingEntry(caller, 'ACCESS_RECORDING_DOWNLOAD'));
      expectEventId(entries[0], body.eventId);
      expect(entries[0].clientOccurredAt?.toISOString()).toBe(OCCURRED_AT);
      expectRecordedNow(entries[0], startedAt);
    });

    it('should record a report without a client time', async () => {
      const lastId = await lastEntryId();
      const body = playback();
      delete body.occurredAt;

      expectNoContent(await report(body));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject(recordingEntry('EVALUATOR', 'ACCESS_RECORDING_PLAY'));
      expect(entries[0].clientOccurredAt).toBeNull();
    });

    it('should record a later playback of the same recording as a new entry', async () => {
      const lastId = await lastEntryId();
      const first = playback();
      const later = playback({ occurredAt: LATER_OCCURRED_AT });

      expectNoContent(await report(first));
      expectNoContent(await report(later));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(2);
      expectEventId(entries[0], first.eventId);
      expectEventId(entries[1], later.eventId);
      expect(entries[0].clientOccurredAt?.toISOString()).toBe(OCCURRED_AT);
      expect(entries[1].clientOccurredAt?.toISOString()).toBe(LATER_OCCURRED_AT);
      expect(entries[1].recordedAt.getTime()).toBeGreaterThanOrEqual(
        entries[0].recordedAt.getTime(),
      );
    });

    it('should store a report sent twice only once', async () => {
      const lastId = await lastEntryId();
      const body = playback();

      expectNoContent(await report(body));
      expectNoContent(await report(body));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expectEventId(entries[0], body.eventId);
    });

    it('should store concurrent copies of a report only once', async () => {
      const lastId = await lastEntryId();
      const body = playback();

      const responses = await Promise.all([report(body), report(body), report(body)]);

      responses.forEach(expectNoContent);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expectEventId(entries[0], body.eventId);
    });

    it.each([
      {
        reuse: 'by another user',
        first: { caller: 'EVALUATOR' as Caller, overrides: () => ({}) },
        reused: { caller: 'COORDINATOR' as Caller, overrides: () => ({}) },
      },
      {
        reuse: 'for another recording',
        first: { caller: 'ADMIN' as Caller, overrides: () => ({}) },
        reused: { caller: 'ADMIN' as Caller, overrides: () => ({ recordingId: otherRecordingId }) },
      },
      {
        reuse: 'for another action',
        first: { caller: 'EVALUATOR' as Caller, overrides: () => ({}) },
        reused: {
          caller: 'EVALUATOR' as Caller,
          overrides: () => ({ action: 'ACCESS_RECORDING_DOWNLOAD' }),
        },
      },
    ])('should refuse an event id reused $reuse', async ({ first, reused }) => {
      const body = playback(first.overrides());
      expectNoContent(await report(body, first.caller));
      const stored = await findByEventId(String(body.eventId));
      const lastId = await lastEntryId();

      const response = await report({ ...body, ...reused.overrides() }, reused.caller);

      expect(response.status).toBe(409);
      expect(response.body).toEqual(eventConflict);
      expect(await findByEventId(String(body.eventId))).toEqual(stored);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it('should record a denied access for an evaluator without access to the recording', async () => {
      const lastId = await lastEntryId();

      const response = await report(playback({ recordingId: otherRecordingId }));

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        statusCode: 403,
        message: 'You are not assigned to this assessment',
        error: 'Forbidden',
      });
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'ACCESS_DENIED',
        origin: 'SERVER',
        ...expectedActor('EVALUATOR'),
        context: ROUTE,
        recordingId: null,
        assessmentId: null,
        studentId: null,
        cycleId: null,
      });
      expect(detailsOf(entries[0])).toEqual({ reason: 'FORBIDDEN' });
    });

    it('should answer 404 for a recording that does not exist and record nothing', async () => {
      const lastId = await lastEntryId();

      const response = await report(playback({ recordingId: MISSING_ID }), 'ADMIN');

      expect(response.status).toBe(404);
      expect(response.body.message).toBe('Audio recording not found');
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it('should not record a served file for a reported playback', async () => {
      const lastId = await lastEntryId();

      expectNoContent(await report(playback()));

      const entries = await entriesAfter(lastId);
      expect(entries.map((entry) => entry.action)).toEqual(['ACCESS_RECORDING_PLAY']);
    });
  });

  describe('Student searches', () => {
    it.each<{ screen: string; caller: UserKey; withClass: boolean }>([
      { screen: 'CLASS_VIEW', caller: 'EVALUATOR', withClass: true },
      { screen: 'CLASS_STUDENTS', caller: 'EVALUATOR', withClass: true },
      { screen: 'CLASS_SUMMARY', caller: 'EVALUATOR', withClass: true },
      { screen: 'MY_ASSIGNMENTS', caller: 'EVALUATOR', withClass: false },
      { screen: 'DATA_VERIFICATION', caller: 'COORDINATOR', withClass: false },
      { screen: 'DATA_VERIFICATION', caller: 'ADMIN', withClass: false },
      { screen: 'STUDENT_MANAGEMENT', caller: 'ADMIN', withClass: false },
    ])(
      'should accept a search on $screen reported by $caller',
      async ({ screen, caller, withClass }) => {
        const lastId = await lastEntryId();
        const body = search({ screen, classId: withClass ? classId : undefined });

        expectNoContent(await report(body, caller));

        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          action: 'ACCESS_STUDENT_SEARCH',
          origin: 'BROWSER',
          ...expectedActor(caller),
          context: screen,
          classId: withClass ? classId : null,
        });
      },
    );

    it.each<{ screen: string; caller: UserKey }>([
      { screen: 'STUDENT_MANAGEMENT', caller: 'EVALUATOR' },
      { screen: 'STUDENT_MANAGEMENT', caller: 'COORDINATOR' },
      { screen: 'DATA_VERIFICATION', caller: 'EVALUATOR' },
    ])(
      'should refuse a search on $screen reported by $caller and record the denial',
      async ({ screen, caller }) => {
        const lastId = await lastEntryId();

        const response = await report(search({ screen, classId: undefined }), caller);

        expect(response.status).toBe(403);
        expect(response.body).toEqual({
          statusCode: 403,
          message: 'Insufficient permissions',
          error: 'Forbidden',
        });
        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          action: 'ACCESS_DENIED',
          origin: 'SERVER',
          ...expectedActor(caller),
          context: ROUTE,
          classId: null,
          cycleId: null,
          recordCount: null,
        });
        expect(detailsOf(entries[0])).toEqual({ reason: 'FORBIDDEN' });
      },
    );

    it.each(['CLASS_VIEW', 'CLASS_STUDENTS'])(
      'should refuse a search on %s of a class not assigned to the evaluator and record the denial',
      async (screen) => {
        const lastId = await lastEntryId();

        const response = await report(search({ screen, classId: otherClassId }));

        expect(response.status).toBe(403);
        expect(response.body).toEqual(notAssigned);
        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          action: 'ACCESS_DENIED',
          origin: 'SERVER',
          ...expectedActor('EVALUATOR'),
          context: ROUTE,
          classId: null,
          cycleId: null,
          recordCount: null,
        });
        expect(detailsOf(entries[0])).toEqual({ reason: 'NOT_ASSIGNED' });
      },
    );

    it('should answer an evaluator the same for a class that does not exist as for one not assigned', async () => {
      const response = await report(search({ classId: MISSING_ID }));

      expect(response.status).toBe(403);
      expect(response.body).toEqual(notAssigned);
    });

    it.each<UserKey>(['ADMIN', 'COORDINATOR'])(
      'should record a class search by %s without an assignment to the class',
      async (caller) => {
        const lastId = await lastEntryId();

        expectNoContent(await report(search({ classId: otherClassId }), caller));

        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          action: 'ACCESS_STUDENT_SEARCH',
          ...expectedActor(caller),
          context: 'CLASS_STUDENTS',
          classId: otherClassId,
          cycleId,
        });
      },
    );

    it('should record a search on the class summary of any class, as its route delivers it', async () => {
      const lastId = await lastEntryId();

      expectNoContent(await report(search({ screen: 'CLASS_SUMMARY', classId: otherClassId })));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'ACCESS_STUDENT_SEARCH',
        ...expectedActor('EVALUATOR'),
        context: 'CLASS_SUMMARY',
        classId: otherClassId,
        cycleId,
      });
    });

    it.each([
      { recordCount: 0, loadedCount: 2 },
      { recordCount: 3, loadedCount: 3 },
    ])(
      'should record a class search with $recordCount matching rows',
      async ({ recordCount, loadedCount }) => {
        const lastId = await lastEntryId();
        const startedAt = Date.now();
        const body = search({ screen: 'CLASS_VIEW', recordCount, loadedCount });

        expectNoContent(await report(body));

        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          action: 'ACCESS_STUDENT_SEARCH',
          origin: 'BROWSER',
          ...expectedActor('EVALUATOR'),
          context: 'CLASS_VIEW',
          classId,
          cycleId,
          studentId: null,
          assessmentId: null,
          recordingId: null,
          recordCount,
        });
        expect(detailsOf(entries[0])).toEqual({ loadedCount });
        expectEventId(entries[0], body.eventId);
        expect(entries[0].clientOccurredAt?.toISOString()).toBe(OCCURRED_AT);
        expectRecordedNow(entries[0], startedAt);
      },
    );

    it('should store no class or cycle for a search on a screen not tied to a class', async () => {
      const lastId = await lastEntryId();

      expectNoContent(
        await report(search({ screen: 'STUDENT_MANAGEMENT', classId: undefined }), 'ADMIN'),
      );

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'ACCESS_STUDENT_SEARCH',
        ...expectedActor('ADMIN'),
        context: 'STUDENT_MANAGEMENT',
        classId: null,
        cycleId: null,
        recordCount: 1,
      });
      expect(detailsOf(entries[0])).toEqual({ loadedCount: 2 });
    });

    it.each([
      [
        'a class screen without classId',
        () => search({ screen: 'CLASS_VIEW', classId: undefined }),
      ],
      ['a screen without class with classId', () => search({ screen: 'MY_ASSIGNMENTS' })],
      ['more matching rows than loaded rows', () => search({ recordCount: 3, loadedCount: 2 })],
      ['no screen', () => search({ screen: undefined })],
      ['no recordCount', () => search({ recordCount: undefined })],
      ['no loadedCount', () => search({ loadedCount: undefined })],
      ['an unknown screen', () => search({ screen: 'REPORTS' })],
    ])('should reject %s and record nothing', async (_name, body) => {
      const lastId = await lastEntryId();

      const response = await report(body());

      expect(response.status).toBe(400);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it('should answer 404 for a class that does not exist and record nothing', async () => {
      const lastId = await lastEntryId();

      const response = await report(search({ classId: MISSING_ID }), 'ADMIN');

      expect(response.status).toBe(404);
      expect(response.body.message).toBe('Class not found');
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it.each<[string, unknown]>([
      ['searchText', TYPED_TEXT],
      ['query', TYPED_TEXT],
      ['term', TYPED_TEXT],
      ['studentName', TYPED_TEXT],
      ['results', [TYPED_TEXT]],
    ])('should reject a report that carries %s and keep no trace of it', async (field, value) => {
      const lastId = await lastEntryId();

      const response = await report(search({ [field]: value }));

      expect(response.status).toBe(400);
      expect(response.text).not.toContain('Typedvalue');
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it('should record a later search with a new event id as a new entry', async () => {
      const lastId = await lastEntryId();
      const first = search();
      const later = search({ recordCount: 0, occurredAt: LATER_OCCURRED_AT });

      expectNoContent(await report(first));
      expectNoContent(await report(later));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(2);
      expectEventId(entries[0], first.eventId);
      expectEventId(entries[1], later.eventId);
      expect(entries.map((entry) => entry.recordCount)).toEqual([1, 0]);
    });
  });

  describe('Class summary exports', () => {
    it('should record a CSV export with its row count', async () => {
      const lastId = await lastEntryId();
      const body = csvExport();

      expectNoContent(await report(body, 'COORDINATOR'));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'EXPORT_CLASS_SUMMARY_CSV',
        origin: 'BROWSER',
        ...expectedActor('COORDINATOR'),
        context: 'CLASS_SUMMARY',
        classId,
        cycleId,
        studentId: null,
        assessmentId: null,
        recordingId: null,
        recordCount: 2,
      });
      expect(detailsOf(entries[0])).toEqual({ format: 'CSV' });
      expectEventId(entries[0], body.eventId);
      expect(entries[0].clientOccurredAt?.toISOString()).toBe(OCCURRED_AT);
    });

    it('should record a print without a row count or details', async () => {
      const lastId = await lastEntryId();

      expectNoContent(await report(printExport(), 'COORDINATOR'));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'EXPORT_CLASS_SUMMARY_PRINT',
        origin: 'BROWSER',
        context: 'CLASS_SUMMARY',
        classId,
        cycleId,
        recordCount: null,
        details: null,
      });
    });

    it.each([
      ['a CSV export without recordCount', () => csvExport({ recordCount: undefined })],
      ['a print with recordCount', () => printExport({ recordCount: 2 })],
      ['a CSV export with recordingId', () => csvExport({ recordingId })],
      ['a print with recordingId', () => printExport({ recordingId })],
      ['a CSV export with screen', () => csvExport({ screen: 'CLASS_SUMMARY' })],
      ['a print with screen', () => printExport({ screen: 'CLASS_SUMMARY' })],
      ['a CSV export without classId', () => csvExport({ classId: undefined })],
    ])('should reject %s and record nothing', async (_name, body) => {
      const lastId = await lastEntryId();

      const response = await report(body(), 'COORDINATOR');

      expect(response.status).toBe(400);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it.each([
      ['a CSV export', () => csvExport({ classId: MISSING_ID })],
      ['a print', () => printExport({ classId: MISSING_ID })],
    ])('should answer 404 for %s of a class that does not exist', async (_name, body) => {
      const lastId = await lastEntryId();

      const response = await report(body(), 'COORDINATOR');

      expect(response.status).toBe(404);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it('should record an export of any class, as the class summary route delivers it', async () => {
      const lastId = await lastEntryId();

      expectNoContent(await report(csvExport({ classId: otherClassId })));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'EXPORT_CLASS_SUMMARY_CSV',
        ...expectedActor('EVALUATOR'),
        classId: otherClassId,
        cycleId,
      });
    });
  });

  describe('Repeated reports', () => {
    it.each([
      {
        reuse: 'for a search on another screen',
        first: () => search({ screen: 'CLASS_VIEW' }),
        changes: { screen: 'CLASS_STUDENTS' },
      },
      {
        reuse: 'for a search with another row count',
        first: () => search(),
        changes: { recordCount: 2 },
      },
      {
        reuse: 'for a CSV export with another row count',
        first: () => csvExport(),
        changes: { recordCount: 3 },
      },
    ])('should refuse an event id reused $reuse', async ({ first, changes }) => {
      const body = first();
      expectNoContent(await report(body));
      const stored = await findByEventId(String(body.eventId));
      const lastId = await lastEntryId();

      const response = await report({ ...body, ...changes });

      expect(response.status).toBe(409);
      expect(response.body).toEqual(eventConflict);
      expect(await findByEventId(String(body.eventId))).toEqual(stored);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it.each([
      ['search', () => search()],
      ['CSV export', () => csvExport()],
    ])('should store a %s report sent twice only once', async (_name, first) => {
      const lastId = await lastEntryId();
      const body = first();

      expectNoContent(await report(body));
      expectNoContent(await report(body));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expectEventId(entries[0], body.eventId);
    });

    it('should keep the first client time when a report is sent again with another time', async () => {
      const lastId = await lastEntryId();
      const body = playback();

      expectNoContent(await report(body));
      expectNoContent(await report({ ...body, occurredAt: LATER_OCCURRED_AT }));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expectEventId(entries[0], body.eventId);
      expect(entries[0].clientOccurredAt?.toISOString()).toBe(OCCURRED_AT);
    });
  });

  describe('Shape of the report', () => {
    it.each([
      ['no eventId', () => playback({ eventId: undefined })],
      ['an eventId that is not a UUID', () => playback({ eventId: 'event-1' })],
      ['an unknown action', () => playback({ action: 'ACCESS_RECORDING_PAUSE' })],
      ['no action', () => playback({ action: undefined })],
      ...[
        'ACCESS_STUDENT_VIEW',
        'ACCESS_DENIED',
        'EXPORT_AUDIT_LOG',
        'ACCESS_RECORDING_FILE_SERVED',
      ].map((action): [string, () => EventReport] => [
        `the server action ${action}`,
        () => playback({ action }),
      ]),
    ])('should reject %s and record nothing', async (_name, body) => {
      const lastId = await lastEntryId();

      const response = await report(body());

      expect(response.status).toBe(400);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    const invalidIds: unknown[] = [0, -1, 1.5, '5', 2147483648, 99999999999];

    it.each(invalidIds)('should reject the recording id %p and record nothing', async (id) => {
      const lastId = await lastEntryId();

      const response = await report(playback({ recordingId: id }), 'ADMIN');

      expect(response.status).toBe(400);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it.each(invalidIds)('should reject the class id %p and record nothing', async (id) => {
      const lastId = await lastEntryId();

      const response = await report(csvExport({ classId: id }), 'ADMIN');

      expect(response.status).toBe(400);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });

    it.each(['yesterday', '0000-01-01T00:00:00.000Z', '2200-01-01T00:00:00.000Z'])(
      'should reject the client time %p and record nothing',
      async (occurredAt) => {
        const lastId = await lastEntryId();

        const response = await report(playback({ occurredAt }));

        expect(response.status).toBe(400);
        expect(await entriesAfter(lastId)).toHaveLength(0);
      },
    );

    it.each(['actorUserId', 'userId', 'studentId', 'assessmentId', 'cycleId'])(
      'should reject a report that sets %s and record nothing',
      async (field) => {
        const lastId = await lastEntryId();

        const response = await report(playback({ [field]: userIds.ADMIN }));

        expect(response.status).toBe(400);
        expect(await entriesAfter(lastId)).toHaveLength(0);
      },
    );

    it.each([
      [
        'classId on a screen without class',
        () => search({ screen: 'MY_ASSIGNMENTS', classId: null }),
        { classId: null, cycleId: null },
      ],
      [
        'occurredAt of a playback',
        () => playback({ occurredAt: null }),
        { clientOccurredAt: null },
      ],
      ['recordingId of a search', () => search({ recordingId: null }), { recordingId: null }],
      ['recordCount of a print', () => printExport({ recordCount: null }), { recordCount: null }],
    ])('should treat a null %s as absent', async (_name, body, columns) => {
      const lastId = await lastEntryId();
      const sent = body();

      expectNoContent(await report(sent));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ action: sent.action, ...columns });
    });
  });

  describe('Callers', () => {
    it('should refuse a machine-to-machine caller and record the denial', async () => {
      const lastId = await lastEntryId();

      const response = await report(playback(), 'CLIENT');

      expect(response.status).toBe(403);
      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'ACCESS_DENIED',
        origin: 'SERVER',
        actorType: 'CLIENT',
        actorUserId: null,
        actorSubject: clientSubject,
        context: ROUTE,
        recordingId: null,
      });
      expect(detailsOf(entries[0])).toEqual({ reason: 'FORBIDDEN' });
    });

    it('should refuse a caller whose account is deactivated and record only the denial', async () => {
      await prisma.user.update({ where: { id: userIds.EVALUATOR }, data: { isActive: false } });
      const lastId = await lastEntryId();

      try {
        const response = await report(playback());

        expect(response.status).toBe(403);
        expect(response.body.message).toContain('deactivated');
        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          action: 'ACCESS_DENIED',
          ...expectedActor('EVALUATOR'),
          context: ROUTE,
          recordingId: null,
        });
      } finally {
        await prisma.user.update({ where: { id: userIds.EVALUATOR }, data: { isActive: true } });
      }
    });

    it('should refuse a request that carries no authenticated caller and record nothing', async () => {
      jest.spyOn(MockAuthGuard.prototype, 'canActivate').mockResolvedValueOnce(true);
      const lastId = await lastEntryId();

      const response = await report(playback());

      expect(response.status).toBe(403);
      expect(response.body.message).toBe('User not authenticated');
      expect(
        await prisma.accessAuditLog.count({ where: { id: { gt: lastId }, context: ROUTE } }),
      ).toBe(0);
      expect(await entriesAfter(lastId)).toHaveLength(0);
    });
  });

  describe('Write failure', () => {
    it('should answer 503 and store nothing, then store the same report once', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      jest
        .spyOn(prisma.accessAuditLog, 'create')
        .mockRejectedValueOnce(new Error('Connection lost'));
      const lastId = await lastEntryId();
      const body = playback();

      const failed = await report(body);

      expect(failed.status).toBe(503);
      expect(failed.body).toEqual(auditLogUnavailable);
      expect(await entriesAfter(lastId)).toHaveLength(0);

      expectNoContent(await report(body));

      const entries = await entriesAfter(lastId);
      expect(entries).toHaveLength(1);
      expectEventId(entries[0], body.eventId);
      expect(entries[0]).toMatchObject(recordingEntry('EVALUATOR', 'ACCESS_RECORDING_PLAY'));
    });

    it.each([
      [
        'the recording of a playback',
        () => playback(),
        () => jest.spyOn(prisma.audioRecording, 'findUnique'),
      ],
      [
        'the assignment to a searched class',
        () => search(),
        () => jest.spyOn(prisma.evaluatorAssignment, 'findFirst'),
      ],
      ['the class of an export', () => csvExport(), () => jest.spyOn(prisma.class, 'findUnique')],
    ])(
      'should answer 503 when %s cannot be read, then store the same report once',
      async (_name, build, spyOnRead) => {
        jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        const read: jest.SpyInstance = spyOnRead();
        read.mockRejectedValueOnce(new Error('Connection lost'));
        const lastId = await lastEntryId();
        const body = build();

        const failed = await report(body);

        expect(failed.status).toBe(503);
        expect(failed.body).toEqual(auditLogUnavailable);
        expect(await entriesAfter(lastId)).toHaveLength(0);

        expectNoContent(await report(body));

        const entries = await entriesAfter(lastId);
        expect(entries).toHaveLength(1);
        expectEventId(entries[0], body.eventId);
      },
    );
  });

  describe('Request log', () => {
    const loggedLines = (...spies: jest.SpyInstance[]) =>
      spies.flatMap((spy) => spy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')));

    it.each([
      ['an accepted report', () => search(), 204],
      ['a rejected report', () => search({ searchText: TYPED_TEXT }), 400],
    ])('should not log the content of %s', async (_name, body, status) => {
      const logged = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const errored = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const sent = body();

      const response = await report(sent);

      expect(response.status).toBe(status);
      for (const line of loggedLines(logged, warned, errored)) {
        expect(line).not.toContain('access-events');
        expect(line.toLowerCase()).not.toContain(String(sent.eventId).toLowerCase());
        expect(line).not.toContain('Typedvalue');
      }
    });

    it('should not log a report that an Express server routed from an address with a trailing slash', () => {
      const logged = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const handle = jest.fn(() => of(undefined));
      const routed = {
        method: 'POST',
        url: '/api/v1/audit/access-events/',
        route: { path: '/api/v1/audit/access-events' },
        body: search({ searchText: TYPED_TEXT }),
      };
      const context = {
        switchToHttp: () => ({ getRequest: () => routed }),
      } as unknown as ExecutionContext;

      new AuditLogInterceptor().intercept(context, { handle });

      expect(handle).toHaveBeenCalledTimes(1);
      expect(logged).not.toHaveBeenCalled();
    });

    it.each([
      ['other mutations of assessments', ''],
      ['a mutation whose query string names the report route', '?from=/audit/access-events'],
    ])('should keep logging %s', async (_name, query) => {
      const logged = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

      const response = await request(app.getHttpServer())
        .post(`/api/v1/assessments/${assessmentId}/validate-submission${query}`)
        .set('X-Mock-User-Id', String(userIds.ADMIN));

      expect(response.status).toBe(201);
      expect(loggedLines(logged)).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            `[AUDIT] POST /api/v1/assessments/${assessmentId}/validate-submission`,
          ),
        ]),
      );
    });
  });

  describe('Audit log listing', () => {
    it('should deliver each reported playback as its own item', async () => {
      const first = playback();
      const later = playback({ occurredAt: LATER_OCCURRED_AT });
      expectNoContent(await report(first));
      expectNoContent(await report(later));

      const response = await request(app.getHttpServer())
        .get(
          '/api/v1/audit/logs?source=ACCESS&action=ACCESS_RECORDING_PLAY' +
            `&changedBy=${userIds.EVALUATOR}&limit=1000`,
        )
        .set('X-Mock-User-Id', String(userIds.ADMIN))
        .expect(200);

      const items = (response.body.data as FeedItem[]).filter((item) =>
        [first.eventId, later.eventId].includes(item.eventId.toLowerCase()),
      );
      expect(items).toHaveLength(2);
      const byEvent = (eventId: unknown) =>
        items.find((item) => item.eventId.toLowerCase() === eventId) as FeedItem;
      for (const [body, occurredAt] of [
        [first, OCCURRED_AT],
        [later, LATER_OCCURRED_AT],
      ] as const) {
        const item = byEvent(body.eventId);
        expect(item).toMatchObject({
          origin: 'BROWSER',
          recordingId,
          clientOccurredAt: occurredAt,
        });
        expect(item.recordedAt).not.toBe(item.clientOccurredAt);
        expect(Number.isNaN(Date.parse(item.recordedAt))).toBe(false);
      }
    });
  });
});
