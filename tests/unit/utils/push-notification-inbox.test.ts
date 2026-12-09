const mockPrisma = {
  notification: { create: jest.fn().mockResolvedValue({ id: 'notice' }) },
  deviceToken: { findMany: jest.fn().mockResolvedValue([]) },
};
const mockSend = jest.fn();
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn() } }));
jest.mock('../../../src/utils/firebase', () => ({ isFirebaseConfigured: jest.fn(() => false) }));
jest.mock('firebase-admin/messaging', () => ({ getMessaging: () => ({ sendEachForMulticast: mockSend, send: mockSend }) }));
import { PushNotificationService } from '../../../src/utils/push-notification';
import { isFirebaseConfigured } from '../../../src/utils/firebase';

describe('Service notification inbox delivery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (isFirebaseConfigured as jest.Mock).mockReturnValue(false);
    mockPrisma.deviceToken.findMany.mockResolvedValue([]);
  });
  it('delivers actionable booking alerts to every device with Android priority and iOS sound', async () => {
    (isFirebaseConfigured as jest.Mock).mockReturnValue(true);
    mockPrisma.deviceToken.findMany.mockResolvedValue([{ token: 'one' }, { token: 'two' }]);
    mockSend.mockResolvedValue('message-id');
    await PushNotificationService.sendBookingToUser('provider', {
      id: 'booking', patientName: 'Patient', patientPhone: '9876543210',
      age: 30, gender: 'FEMALE', concern: 'Care', consultationType: 'HOME_VISIT',
      amount: 500, paymentMode: 'ONLINE', staffType: 'NURSE',
    });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({
      android: { priority: 'high', ttl: 30000 },
      data: expect.objectContaining({ type: 'NEW_BOOKING', bookingId: 'booking', staffType: 'NURSE' }),
      apns: expect.objectContaining({ payload: { aps: expect.objectContaining({
        sound: 'default', category: 'booking_request', alert: expect.any(Object),
      }) } }),
    }));
  });
  it('records service updates without Firebase or a device token', async () => {
    await PushNotificationService.sendToUser('patient-user', 'Doctor accepted', 'Your visit is confirmed', { type: 'BOOKING_ACCEPTED' });
    expect(mockPrisma.notification.create).toHaveBeenCalledWith({ data: {
      userId: 'patient-user', title: 'Doctor accepted', body: 'Your visit is confirmed', data: JSON.stringify({ type: 'BOOKING_ACCEPTED' }),
    } });
    expect(mockSend).not.toHaveBeenCalled();
  });
  it('creates one inbox entry for multiple devices even when push fails', async () => {
    (isFirebaseConfigured as jest.Mock).mockReturnValue(true);
    mockPrisma.deviceToken.findMany.mockResolvedValue([{ token: 'one' }, { token: 'two' }]);
    mockSend.mockRejectedValue(new Error('Push unavailable'));
    await PushNotificationService.sendToUser('patient-user', 'Nurse arriving', 'Visit update');
    expect(mockPrisma.notification.create).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ tokens: ['one', 'two'] }));
  });
});
