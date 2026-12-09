jest.mock('../../../../src/modules/notifications/notifications.service', () => ({
  NotificationsService: { sendCustomNotification: jest.fn() },
}));
jest.mock('../../../../src/utils/logger', () => ({
  __esModule: true, default: { error: jest.fn() },
}));
import { notifyProviderApproved } from '../../../../src/modules/providers/provider-approval-notify';
import { NotificationsService } from '../../../../src/modules/notifications/notifications.service';

describe('provider registration approval notifications', () => {
  const send = NotificationsService.sendCustomNotification as jest.Mock;
  beforeEach(() => { send.mockReset(); send.mockResolvedValue(undefined); });

  it.each(['DOCTOR', 'NURSE', 'PHYSIOTHERAPIST', 'CARETAKER', 'LAB_TECHNICIAN', 'PHARMACY_VENDOR', 'LAB', 'PHARMACY'])(
    'notifies the approved %s on their own devices with a visible notification', async role => {
      await notifyProviderApproved({ userId: 'provider-1', profileId: 'profile-1', role }, 'PENDING', 'APPROVED');
      expect(send).toHaveBeenCalledWith('provider-1', expect.objectContaining({
        type: 'PROVIDER_APPROVED', status: 'APPROVED', role, profileId: 'profile-1',
        title: expect.any(String), body: expect.any(String),
      }), 'high', '86400s');
    });

  it.each([['APPROVED', 'APPROVED'], ['PENDING', 'REJECTED'], ['PENDING', 'PENDING']])(
    'does not notify for %s to %s', async (previous, next) => {
      await notifyProviderApproved({ userId: 'provider-1', profileId: 'profile-1', role: 'DOCTOR' }, previous, next);
      expect(send).not.toHaveBeenCalled();
    });

  it('does not fail the approval when Firebase is unavailable', async () => {
    send.mockRejectedValue(new Error('FCM unavailable'));
    await expect(notifyProviderApproved({ userId: 'provider-1', profileId: 'profile-1', role: 'NURSE' },
      'PENDING', 'APPROVED')).resolves.toBeUndefined();
  });
});
