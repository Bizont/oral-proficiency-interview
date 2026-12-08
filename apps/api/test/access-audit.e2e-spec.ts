import { Test, TestingModule } from '@nestjs/testing';
import {
  ConflictException,
  INestApplication,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { AccessAuditService } from '../src/modules/audit/access-audit.service';
import {
  BrowserAccessAuditEntry,
  ServerAccessAuditEntry,
} from '../src/modules/audit/access-audit.types';

describe('Access audit log (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let accessAudit: AccessAuditService;

  // Every entry written by this suite carries this context, so cleanup removes only its own rows.
  const context = `TEST ${randomUUID()}`;

  // Ids outside any real range: the table has no foreign keys, so they need no fixtures.
  const userId = 900001;
  const studentId = 900002;
  const assessmentId = 900003;
  const classId = 900004;
  const recordingId = 900005;
  const cycleId = 900006;

  const serverEntry = (
    overrides: Partial<ServerAccessAuditEntry> = {},
  ): ServerAccessAuditEntry => ({
    action: 'ACCESS_STUDENT_VIEW',
    principal: { id: userId, externalAuthId: 'auth0|access-audit-user' },
    context,
    ...overrides,
  });

  const browserEntry = (
    overrides: Partial<BrowserAccessAuditEntry> = {},
  ): BrowserAccessAuditEntry => ({
    action: 'ACCESS_RECORDING_PLAY',
    origin: 'BROWSER',
    eventId: randomUUID(),
    principal: { id: userId, externalAuthId: 'auth0|access-audit-user' },
    context,
    recordingId,
    assessmentId,
    ...overrides,
  });

  const countEntries = () => prisma.accessAuditLog.count({ where: { context } });

  const logAndFind = async (entry: ServerAccessAuditEntry) => {
    await accessAudit.logAccess(entry);
    return prisma.accessAuditLog.findFirstOrThrow({ where: { context }, orderBy: { id: 'desc' } });
  };

  const findByEventId = (eventId: string) =>
    prisma.accessAuditLog.findUniqueOrThrow({ where: { eventId } });

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    prisma = app.get<PrismaService>(PrismaService);
    accessAudit = app.get<AccessAuditService>(AccessAuditService);
    await app.init();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma?.accessAuditLog.deleteMany({ where: { context } });
    await app?.close();
  });

  describe('Actor', () => {
    it('should record an application user by its user id', async () => {
      const stored = await logAndFind(serverEntry());

      expect(stored.actorType).toBe('USER');
      expect(stored.actorUserId).toBe(userId);
      expect(stored.actorSubject).toBeNull();
    });

    it('should record a machine-to-machine caller by its token subject', async () => {
      const stored = await logAndFind(
        serverEntry({
          principal: { externalAuthId: 'reporting-client@clients', gty: 'client-credentials' },
        }),
      );

      expect(stored.actorType).toBe('CLIENT');
      expect(stored.actorUserId).toBeNull();
      expect(stored.actorSubject).toBe('reporting-client@clients');
    });

    it('should record a machine-to-machine caller without a subject as a client', async () => {
      const stored = await logAndFind(serverEntry({ principal: { gty: 'client-credentials' } }));

      expect(stored.actorType).toBe('CLIENT');
      expect(stored.actorUserId).toBeNull();
      expect(stored.actorSubject).toBeNull();
    });

    it('should record a subject without an application user as external', async () => {
      const stored = await logAndFind(
        serverEntry({ principal: { externalAuthId: 'auth0|not-provisioned' } }),
      );

      expect(stored.actorType).toBe('EXTERNAL');
      expect(stored.actorUserId).toBeNull();
      expect(stored.actorSubject).toBe('auth0|not-provisioned');
    });

    it('should record an unknown actor when the principal has no identity', async () => {
      const stored = await logAndFind(serverEntry({ principal: {} }));

      expect(stored.actorType).toBe('UNKNOWN');
      expect(stored.actorUserId).toBeNull();
      expect(stored.actorSubject).toBeNull();
    });
  });

  describe('Entry content', () => {
    it('should store the accessed resources and leave the others empty', async () => {
      const stored = await logAndFind(serverEntry({ studentId, cycleId }));

      expect(stored.action).toBe('ACCESS_STUDENT_VIEW');
      expect(stored.origin).toBe('SERVER');
      expect(stored.context).toBe(context);
      expect(stored.studentId).toBe(studentId);
      expect(stored.cycleId).toBe(cycleId);
      expect(stored.assessmentId).toBeNull();
      expect(stored.classId).toBeNull();
      expect(stored.recordingId).toBeNull();
      expect(stored.recordCount).toBeNull();
      expect(stored.details).toBeNull();
    });

    it('should keep a record count of zero', async () => {
      const stored = await logAndFind(
        serverEntry({ action: 'ACCESS_STUDENT_LIST', classId, recordCount: 0 }),
      );

      expect(stored.recordCount).toBe(0);
    });

    it.each([99999999999, 0, -5, 1.5, NaN])(
      'should leave out the identifier %p, which no record can have',
      async (id) => {
        const stored = await logAndFind(
          serverEntry({ action: 'ACCESS_STUDENT_LIST', classId: id, cycleId, recordCount: 0 }),
        );

        expect(stored.classId).toBeNull();
        expect(stored.cycleId).toBe(cycleId);
        expect(stored.recordCount).toBe(0);
      },
    );

    it('should store details as JSON', async () => {
      const stored = await logAndFind(
        serverEntry({ action: 'EXPORT_RESULTS', details: { format: 'csv', roundId: 2 } }),
      );

      expect(JSON.parse(stored.details as string)).toEqual({ format: 'csv', roundId: 2 });
    });

    it('should store details that exactly fill the column', async () => {
      const details = { value: 'x'.repeat(988) };
      expect(JSON.stringify(details)).toHaveLength(1000);

      const stored = await logAndFind(serverEntry({ details }));

      expect(stored.details).toHaveLength(1000);
    });

    it('should store every server entry as its own row', async () => {
      const before = await countEntries();
      await accessAudit.logAccess(serverEntry({ studentId }));
      await accessAudit.logAccess(serverEntry({ studentId }));

      expect(await countEntries()).toBe(before + 2);
    });
  });

  describe('Time', () => {
    it('should set the recorded time on the server', async () => {
      const startedAt = Date.now();
      const stored = await logAndFind(serverEntry());

      expect(Math.abs(stored.recordedAt.getTime() - startedAt)).toBeLessThan(60_000);
      expect(stored.clientOccurredAt).toBeNull();
    });

    it('should keep the client-reported time apart from the recorded time', async () => {
      const startedAt = Date.now();
      const clientOccurredAt = new Date('2026-01-15T10:00:00.000Z');
      const entry = browserEntry({ clientOccurredAt });
      await accessAudit.logAccess(entry);

      const stored = await findByEventId(entry.eventId);
      expect(stored.origin).toBe('BROWSER');
      expect(stored.clientOccurredAt?.toISOString()).toBe(clientOccurredAt.toISOString());
      expect(Math.abs(stored.recordedAt.getTime() - startedAt)).toBeLessThan(60_000);
    });
  });

  describe('Repeated reports', () => {
    it('should store a repeated report only once', async () => {
      const entry = browserEntry();
      await accessAudit.logAccess(entry);
      await expect(accessAudit.logAccess(entry)).resolves.toBeUndefined();

      expect(await prisma.accessAuditLog.count({ where: { eventId: entry.eventId } })).toBe(1);
    });

    it('should store concurrent copies of a report only once', async () => {
      const entry = browserEntry();
      await Promise.all([accessAudit.logAccess(entry), accessAudit.logAccess(entry)]);

      expect(await prisma.accessAuditLog.count({ where: { eventId: entry.eventId } })).toBe(1);
    });

    it('should reject an event id reused for a different recording', async () => {
      const entry = browserEntry();
      await accessAudit.logAccess(entry);

      const reused = accessAudit.logAccess({ ...entry, recordingId: recordingId + 1 });

      await expect(reused).rejects.toBeInstanceOf(ConflictException);
      expect((await findByEventId(entry.eventId)).recordingId).toBe(recordingId);
    });

    it('should reject an event id reused by a different actor', async () => {
      const entry = browserEntry();
      await accessAudit.logAccess(entry);

      const reused = accessAudit.logAccess({ ...entry, principal: { id: userId + 1 } });

      await expect(reused).rejects.toBeInstanceOf(ConflictException);
      expect((await findByEventId(entry.eventId)).actorUserId).toBe(userId);
    });
  });

  describe('Write failure', () => {
    it('should fail with 503 and store nothing when the database is unavailable', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      jest
        .spyOn(prisma.accessAuditLog, 'create')
        .mockRejectedValueOnce(Object.assign(new Error('Connection lost'), { code: 'ESOCKET' }));
      const before = await countEntries();

      const rejected = accessAudit.logAccess(
        serverEntry({
          principal: { externalAuthId: 'reporting-client@clients', gty: 'client-credentials' },
          details: { format: 'csv' },
        }),
      );

      await expect(rejected).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(rejected).rejects.toMatchObject({
        response: { statusCode: 503, error: 'AUDIT_LOG_UNAVAILABLE' },
      });
      expect(await countEntries()).toBe(before);

      const message = String(logged.mock.calls[0][0]);
      expect(message).toContain('ESOCKET');
      expect(message).not.toContain('reporting-client@clients');
      expect(message).not.toContain('csv');
      expect(message).not.toContain('Connection lost');
    });

    it('should fail with 503 when the details do not fit the column', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const before = await countEntries();

      const rejected = accessAudit.logAccess(serverEntry({ details: { value: 'x'.repeat(989) } }));

      await expect(rejected).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(await countEntries()).toBe(before);
    });
  });

  describe('Accessed record lookup', () => {
    it('should record a student that no longer exists without a cycle', async () => {
      await accessAudit.logStudentView({ id: userId }, context, studentId);

      const stored = await prisma.accessAuditLog.findFirstOrThrow({
        where: { context },
        orderBy: { id: 'desc' },
      });
      expect(stored).toMatchObject({
        action: 'ACCESS_STUDENT_VIEW',
        studentId,
        cycleId: null,
      });
    });

    it('should fail with 503 and store nothing when the lookup fails', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      jest.spyOn(prisma.student, 'findUnique').mockRejectedValueOnce(new Error('Connection lost'));
      const before = await countEntries();

      const rejected = accessAudit.logStudentView({ id: userId }, context, studentId);

      await expect(rejected).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(await countEntries()).toBe(before);
    });
  });
});
