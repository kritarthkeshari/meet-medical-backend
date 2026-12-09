const mockPrisma = { $queryRaw: jest.fn(), providerRequest: { findMany: jest.fn() } };
const mockLogger = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };
jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: mockLogger }));
jest.mock('../../src/modules/admin-notifications/admin-notifications.service', () => ({ raiseAdminNotification: jest.fn() }));
jest.mock('../../src/modules/notifications/notifications.service', () => ({ NotificationsService: {} }));

describe('provider request outbox schema readiness', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    mockPrisma.$queryRaw.mockReset().mockResolvedValue([{ ready: true }]);
    mockPrisma.providerRequest.findMany.mockReset().mockResolvedValue([]);
  });
  const worker = () => require('../../src/modules/providers/provider-requests.service').flushProviderRequestAlerts as () => Promise<void>;

  test('missing table logs one actionable warning without querying the missing model', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ ready: false }]);
    const flush = worker();
    await flush();
    await flush();
    expect(mockPrisma.providerRequest.findMany).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('202610160001_provider_requests'));
    expect(mockLogger.error).not.toHaveBeenCalled();
  });
  test('worker automatically resumes when the migration appears', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ ready: false }]).mockResolvedValue([{ ready: true }]);
    const flush = worker();
    await flush();
    await flush();
    await flush();
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(mockPrisma.providerRequest.findMany).toHaveBeenCalledTimes(2);
    expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('resuming queued alerts'));
  });
  test('unexpected database errors remain visible and retryable', async () => {
    mockPrisma.providerRequest.findMany.mockRejectedValueOnce(new Error('Database connection interrupted'));
    const flush = worker();
    await flush();
    await flush();
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('Database connection interrupted'));
    expect(mockPrisma.providerRequest.findMany).toHaveBeenCalledTimes(2);
  });
});
