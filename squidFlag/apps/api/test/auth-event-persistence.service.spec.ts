import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import { AuthEventPersistenceService } from 'src/evaluator/auth-event-persistence.service';
import { type AuthEvent } from 'src/evaluator/evaluator-auth-event';
import { type PrismaService } from 'src/platform/database/prisma.service';

const mockAuthEvent: AuthEvent = {
  eventId: 'test-event-123',
  keyId: 'sk_test1234',
  organizationId: 'org-1234',
  success: true,
  reason: null,
  createdAt: '2026-12-03T00:00:00.000Z',
};

describe('AuthEventPersistenceService', () => {
  let service: AuthEventPersistenceService;
  let upsertMock: jest.Mock<(...args: unknown[]) => Promise<{ id: string }>>;

  beforeEach(() => {
    upsertMock = jest.fn<(...args: unknown[]) => Promise<{ id: string }>>();

    const prisma = {
      sdkAuthenticationLog: {
        upsert: upsertMock,
      },
    } as unknown as PrismaService;

    service = new AuthEventPersistenceService(prisma);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('successful persistence', () => {
    it('calls sdkAuthenticationLog.upsert() with the correct eventId', async () => {
      upsertMock.mockResolvedValueOnce({ id: 'db-id-1' });

      const result = await service.persist(mockAuthEvent);

      expect(result).toBeUndefined();
      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            eventId: mockAuthEvent.eventId,
          },
        }),
      );
    });

    it('maps all event fields correctly', async () => {
      upsertMock.mockResolvedValueOnce({ id: 'db-id-1' });

      await service.persist(mockAuthEvent);

      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({
          create: {
            eventId: mockAuthEvent.eventId,
            keyId: mockAuthEvent.keyId,
            organizationId: mockAuthEvent.organizationId,
            success: mockAuthEvent.success,
            reason: mockAuthEvent.reason,
            createdAt: mockAuthEvent.createdAt,
          },
        }),
      );
    });

    it('uses an empty update object to avoid modifying an existing record', async () => {
      upsertMock.mockResolvedValueOnce({ id: 'db-id-1' });

      await service.persist(mockAuthEvent);

      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({
          update: {},
        }),
      );
    });

    it('completes successfully when the upsert succeeds', async () => {
      upsertMock.mockResolvedValueOnce({ id: 'db-id-1' });

      const result = await service.persist(mockAuthEvent);

      expect(result).toBeUndefined();
    });
  });

  describe('idempotency', () => {
    it('uses eventId as the unique identifier for upsert', async () => {
      upsertMock.mockResolvedValueOnce({ id: 'db-id-1' });

      await service.persist(mockAuthEvent);

      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            eventId: mockAuthEvent.eventId,
          },
        }),
      );
    });

    it('does not update an existing record when the same event is processed again', async () => {
      upsertMock.mockResolvedValueOnce({ id: 'db-id-1' });

      await service.persist(mockAuthEvent);

      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({
          update: {},
        }),
      );
    });

    it('does not create a different record for repeated eventIds', async () => {
      upsertMock
        .mockResolvedValueOnce({ id: 'db-id-1' })
        .mockResolvedValueOnce({ id: 'db-id-1' });

      await service.persist(mockAuthEvent);
      await service.persist(mockAuthEvent);

      expect(upsertMock).toHaveBeenCalledTimes(2);

      for (const [args] of upsertMock.mock.calls) {
        expect(args).toEqual(
          expect.objectContaining({
            where: {
              eventId: mockAuthEvent.eventId,
            },
            update: {},
          }),
        );
      }
    });
  });

  describe('database failures', () => {
    it('propagates database connection errors', async () => {
      upsertMock.mockRejectedValueOnce(new Error('Connection refused'));

      await expect(service.persist(mockAuthEvent)).rejects.toThrow(
        'Connection refused',
      );
    });

    it('propagates database timeout errors', async () => {
      upsertMock.mockRejectedValueOnce(new Error('Query timeout'));

      await expect(service.persist(mockAuthEvent)).rejects.toThrow(
        'Query timeout',
      );
    });

    it('propagates unexpected database errors', async () => {
      upsertMock.mockRejectedValueOnce(
        new Error('Constraint violation on different field'),
      );

      await expect(service.persist(mockAuthEvent)).rejects.toThrow(
        'Constraint violation on different field',
      );
    });

    it('does not convert unrelated errors into ALREADY_EXISTS', async () => {
      upsertMock.mockRejectedValueOnce(new Error('Database unavailable'));

      await expect(service.persist(mockAuthEvent)).rejects.toThrow(
        'Database unavailable',
      );
    });
  });
});
