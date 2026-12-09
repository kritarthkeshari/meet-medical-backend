const mockSend = jest.fn();
const mockPrisma = { deviceToken: { deleteMany: jest.fn() } };
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../src/utils/logger', () => ({ __esModule: true, default: { error: jest.fn() } }));
jest.mock('firebase-admin/messaging', () => ({ getMessaging: () => ({ sendEachForMulticast: mockSend }) }));
import { deliverToDevices } from '../../../src/utils/fcm-delivery';

beforeEach(() => {
  jest.clearAllMocks();
  mockSend.mockImplementation(async ({ tokens }: any) => ({ responses: tokens.map(() => ({ success: true })), successCount: tokens.length, failureCount: 0 }));
});

test('all devices receive a visible high-priority push with sound', async () => {
  const result = await deliverToDevices({ tokens: ['phone-a', 'phone-b', 'tablet'], notification: { title: 'Visit update', body: 'Confirmed' } }, 'user');
  expect(result.successCount).toBe(3);
  expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({
    tokens: ['phone-a', 'phone-b', 'tablet'],
    android: expect.objectContaining({ priority: 'high', notification: { channelId: 'high_importance_channel', sound: 'default' } }),
    apns: expect.objectContaining({ payload: { aps: { sound: 'default' } } }),
  }));
});

test('large accounts are split into supported batches and every device is reached', async () => {
  const tokens = Array.from({ length: 1001 }, (_, index) => `device-${index}`);
  const result = await deliverToDevices({ tokens, data: { type: 'UPDATE' } }, 'user');
  expect(mockSend.mock.calls.map(call => call[0].tokens.length)).toEqual([500, 500, 1]);
  expect(result.successCount).toBe(1001);
});

test('transient failures and invalid payloads never unregister logged-in devices', async () => {
  mockSend.mockResolvedValue({ responses: [
    { success: false, error: { code: 'messaging/server-unavailable' } },
    { success: false, error: { code: 'messaging/invalid-argument' } },
    { success: true },
  ] });
  const result = await deliverToDevices({ tokens: ['offline', 'valid', 'working'] }, 'user');
  expect(result).toMatchObject({ successCount: 1, failureCount: 2 });
  expect(mockPrisma.deviceToken.deleteMany).not.toHaveBeenCalled();
});

test('only permanently dead tokens are removed, scoped to the intended account', async () => {
  mockSend.mockResolvedValue({ responses: [
    { success: false, error: { code: 'messaging/registration-token-not-registered' } },
    { success: true },
  ] });
  await deliverToDevices({ tokens: ['uninstalled', 'phone-b'] }, 'user');
  expect(mockPrisma.deviceToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user', token: { in: ['uninstalled'] } } });
});

test('one rejected batch does not stop delivery to the next batch or delete tokens', async () => {
  mockSend.mockRejectedValueOnce(new Error('FCM temporarily unavailable'));
  const result = await deliverToDevices({ tokens: Array.from({ length: 501 }, (_, index) => `device-${index}`) }, 'user');
  expect(result).toMatchObject({ successCount: 1, failureCount: 500 });
  expect(mockSend).toHaveBeenCalledTimes(2);
  expect(mockPrisma.deviceToken.deleteMany).not.toHaveBeenCalled();
});

test('call controls remain data-only and retain their short lifetime', async () => {
  await deliverToDevices({ tokens: ['phone'], data: { type: 'INCOMING_CALL' }, android: { priority: 'high', ttl: 30000 }, apns: { payload: { aps: { contentAvailable: true } } } }, 'user');
  const message = mockSend.mock.calls[0][0];
  expect(message.notification).toBeUndefined();
  expect(message.android.notification).toBeUndefined();
  expect(message.android.ttl).toBe(30000);
  expect(message.apns.payload.aps.contentAvailable).toBe(true);
});
