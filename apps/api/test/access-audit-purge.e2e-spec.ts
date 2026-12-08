import { Logger } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { RetentionService } from '../src/modules/retention/retention.service';

// The purge deletes every file in audio storage, so this suite runs on stubs:
// it never reaches the real storage or the database.
jest.mock('../src/modules/audio/storage/storage.factory', () => ({
  createStorageAdapter: () => ({
    listObjects: jest.fn().mockResolvedValue([]),
    deleteObject: jest.fn().mockResolvedValue(undefined),
  }),
}));

describe('Cycle purge and the access audit log (e2e)', () => {
  const cycleId = 900006;
  const userId = 900001;
  const batchSize = 10000;
  const purgeCounts = { purgedAssessments: 4, purgedStudents: 9 };

  const count = () => jest.fn().mockResolvedValue(0);

  const buildPrisma = () => ({
    // The purge passes a callback and the pre-purge summary passes a list of counts.
    $transaction: jest.fn((work: unknown) =>
      Array.isArray(work) ? Promise.all(work) : Promise.resolve(purgeCounts),
    ),
    assessmentCycle: {
      findUnique: jest.fn().mockResolvedValue({ id: cycleId, name: 'Test cycle', year: 2026 }),
      update: jest.fn().mockResolvedValue({}),
    },
    student: { count: count() },
    assessment: { count: count() },
    audioRecording: { count: count() },
    class: { count: count() },
    classStudent: { count: count() },
    evaluatorAssignment: { count: count() },
    systemAuditLog: { create: jest.fn().mockResolvedValue({}) },
    accessAuditLog: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  });

  let prisma: ReturnType<typeof buildPrisma>;
  let service: RetentionService;
  let logError: jest.SpyInstance;

  const waitForReset = async () => {
    for (let turn = 0; turn < 100; turn++) {
      const status = service.getResetStatus();
      if (status.status !== 'purging') {
        return status;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error('The reset did not finish');
  };

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    prisma = buildPrisma();
    service = new RetentionService(prisma as unknown as PrismaService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Purge', () => {
    it('should delete the access audit logs of the cycle in batches', async () => {
      prisma.accessAuditLog.deleteMany
        .mockResolvedValueOnce({ count: batchSize })
        .mockResolvedValueOnce({ count: 12 });

      await service.purgeCycleData(cycleId);

      expect(prisma.accessAuditLog.deleteMany).toHaveBeenCalledTimes(2);
      expect(prisma.accessAuditLog.deleteMany).toHaveBeenCalledWith({
        where: { cycleId },
        limit: batchSize,
      });
    });

    it('should delete the access audit logs after the cycle data', async () => {
      await service.purgeCycleData(cycleId);

      const [transactionOrder] = prisma.$transaction.mock.invocationCallOrder;
      const [deleteOrder] = prisma.accessAuditLog.deleteMany.mock.invocationCallOrder;
      expect(transactionOrder).toBeLessThan(deleteOrder);
    });

    it('should finish the purge when the access audit logs cannot be deleted', async () => {
      prisma.accessAuditLog.deleteMany.mockRejectedValue(new Error('Connection lost'));

      await expect(service.purgeCycleData(cycleId)).resolves.toEqual({
        ...purgeCounts,
        purgedAudioFiles: 0,
      });

      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError.mock.calls[0][0]).toContain(`cycle ${cycleId}`);
    });

    it('should not hide a failure of the cycle data deletion', async () => {
      prisma.$transaction.mockRejectedValue(new Error('Transaction failed'));

      await expect(service.purgeCycleData(cycleId)).rejects.toThrow('Transaction failed');

      expect(prisma.accessAuditLog.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('Reset', () => {
    const expectResetRecorded = () => {
      expect(prisma.systemAuditLog.create).toHaveBeenCalledTimes(1);
      expect(prisma.systemAuditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'CYCLE_RESET',
          cycleId,
          performedBy: userId,
          ...purgeCounts,
        }),
      });
    };

    it('should record the reset once the access audit logs are deleted', async () => {
      await service.startReset(cycleId, userId);
      const status = await waitForReset();

      expect(status.status).toBe('completed');
      expect(prisma.accessAuditLog.deleteMany).toHaveBeenCalled();
      expectResetRecorded();
    });

    it('should record the reset when the access audit logs cannot be deleted', async () => {
      prisma.accessAuditLog.deleteMany.mockRejectedValue(new Error('Connection lost'));

      await service.startReset(cycleId, userId);
      const status = await waitForReset();

      expect(status.status).toBe('completed');
      expect(prisma.assessmentCycle.update).toHaveBeenCalledWith({
        where: { id: cycleId },
        data: { isActive: false },
      });
      expectResetRecorded();
    });
  });
});
