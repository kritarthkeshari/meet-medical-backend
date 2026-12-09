jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: {
  doctorBooking: { findUnique: jest.fn() },
} }));
jest.mock('../../src/utils/home-care-contact-policy', () => ({ resolveHomeCareCall: jest.fn() }));
import prisma from '../../src/utils/prisma';
import { resolveHomeCareCall } from '../../src/utils/home-care-contact-policy';
import { canAccessActiveCall } from '../../src/utils/active-call-access';

const row = { status: 'ACCEPTED', patient: { userId: 'patient' }, doctor: { staffProfile: { userId: 'doctor' } } };
beforeEach(() => {
  jest.resetAllMocks();
  (prisma.doctorBooking.findUnique as jest.Mock).mockResolvedValue(row);
});
it.each(['patient', 'doctor'])('allows the booked %s on accepted work', async user => {
  expect(await canAccessActiveCall('booking', user)).toBe(true);
});
it.each(['PENDING', 'EXPIRED', 'CANCELLED', 'COMPLETED', 'REJECTED'])('blocks signalling after a booking becomes %s', async status => {
  expect(await canAccessActiveCall('booking', 'doctor')).toBe(true);
  (prisma.doctorBooking.findUnique as jest.Mock).mockResolvedValue({ ...row, status });
  expect(await canAccessActiveCall('booking', 'doctor')).toBe(false);
});
it('blocks outsiders even if they know a booking ID', async () => {
  expect(await canAccessActiveCall('booking', 'outsider')).toBe(false);
});
it('uses the active home-care rule for nurse, caretaker and physiotherapy calls', async () => {
  (prisma.doctorBooking.findUnique as jest.Mock).mockResolvedValue(null);
  (resolveHomeCareCall as jest.Mock).mockResolvedValue({});
  expect(await canAccessActiveCall('care', 'staff')).toBe(true);
  (resolveHomeCareCall as jest.Mock).mockRejectedValue(new Error('Closed'));
  expect(await canAccessActiveCall('care', 'staff')).toBe(false);
});
it('fails closed on database errors', async () => {
  (prisma.doctorBooking.findUnique as jest.Mock).mockRejectedValue(new Error('Offline'));
  expect(await canAccessActiveCall('booking', 'doctor')).toBe(false);
});
