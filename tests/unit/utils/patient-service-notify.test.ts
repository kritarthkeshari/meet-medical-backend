const mockPrisma = { patientProfile: { findUnique: jest.fn() } };
const mockSend = jest.fn();
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../src/utils/logger', () => ({ __esModule: true, default: { error: jest.fn() } }));
jest.mock('../../../src/utils/push-notification', () => ({ PushNotificationService: { sendToUser: mockSend } }));
import { notifyPatientServiceUpdate } from '../../../src/utils/patient-service-notify';

describe('Patient service notifications', () => {
  beforeEach(() => { jest.clearAllMocks(); mockPrisma.patientProfile.findUnique.mockResolvedValue({ userId: 'patient-user' }); });
  it.each(['Medicine order', 'Lab booking', 'Equipment rental', 'Service booking', 'Ambulance booking'])('delivers %s to the patient user rather than profile ID', async (service) => {
    await notifyPatientServiceUpdate('patient-profile', service, 'booking-123', 'IN_PROGRESS');
    expect(mockSend).toHaveBeenCalledWith('patient-user', `${service} update`, expect.stringContaining('in progress'), {
      type: 'SERVICE_UPDATE', service, bookingId: 'booking-123', status: 'IN_PROGRESS',
    });
  });
  it('delivery errors cannot fail an already committed booking change', async () => {
    mockSend.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(notifyPatientServiceUpdate('patient-profile', 'Service booking', 'booking-123', 'ACCEPTED')).resolves.toBeUndefined();
  });
});
