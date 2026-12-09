const mockTx = {
  $executeRaw: jest.fn(), staffProfile: { findUnique: jest.fn() },
  serviceBooking: { findUnique: jest.fn(), update: jest.fn() },
  nursingRequest: { findUnique: jest.fn(), update: jest.fn() },
  attendanceSession: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), create: jest.fn(), count: jest.fn() },
};
const mockDb = { $transaction: jest.fn(async callback => callback(mockTx)) };
jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: mockDb }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../../src/utils/redis', () => ({ __esModule: true, default: { on: jest.fn() }, isRedisReady: () => false }));
jest.mock('../../src/utils/push-notification', () => ({ PushNotificationService: {} }));
jest.mock('../../src/utils/booking-broadcast.util', () => ({}));
jest.mock('../../src/utils/booking-lifecycle-notify', () => ({}));
jest.mock('../../src/utils/patient-service-notify', () => ({}));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks', () => ({}));
jest.mock('../../src/modules/crm/lead-capture.service', () => ({}));
jest.mock('../../src/modules/bookings/booking-payment.service', () => ({}));
jest.mock('../../src/modules/payments/booking-refund.service', () => ({}));
jest.mock('../../src/modules/patientWallet/patient-wallet.service', () => ({}));
jest.mock('../../src/modules/wallet/wallet.service', () => ({}));
import { BookingsService } from '../../src/modules/bookings/bookings.service';

let days: any[];
let booking: any;
beforeEach(() => {
  jest.clearAllMocks();
  booking = { id: 'booking', staffId: 'staff', status: 'IN_PROGRESS', completionOtp: '1234' };
  days = [1, 2].map(dayNumber => ({ id: `day-${dayNumber}`, bookingId: 'booking', dayNumber, otp: dayNumber === 1 ? '1234' : '5678', isCompleted: false }));
  mockTx.staffProfile.findUnique.mockResolvedValue({ id: 'staff' });
  mockTx.serviceBooking.findUnique.mockImplementation(async () => booking);
  mockTx.nursingRequest.findUnique.mockResolvedValue(null);
  mockTx.attendanceSession.findFirst.mockImplementation(async ({ where }) => typeof where.dayNumber === 'object'
    ? days.find(d => d.dayNumber < where.dayNumber.lt && !d.isCompleted) ?? null
    : days.find(d => d.dayNumber === where.dayNumber) ?? null);
  mockTx.attendanceSession.findMany.mockImplementation(async () => days);
  mockTx.attendanceSession.count.mockImplementation(async () => days.length);
  mockTx.attendanceSession.update.mockImplementation(async ({ where, data }) => {
    const day = days.find(d => d.id === where.id); Object.assign(day, data); return day;
  });
});
test('day 2 is locked until day 1 is verified', async () => {
  await expect(BookingsService.verifySessionOtp('user','booking',2,'5678')).rejects.toThrow('Verify day 1');
  expect(mockTx.attendanceSession.update).not.toHaveBeenCalled();
});
test('wrong OTP does not advance the next day', async () => {
  await expect(BookingsService.verifySessionOtp('user','booking',1,'9999')).rejects.toThrow('Invalid OTP');
  expect(days[0].isCompleted).toBe(false);
  await expect(BookingsService.verifySessionOtp('user','booking',2,'5678')).rejects.toThrow('Verify day 1');
});
test('success advances only this day and retries are idempotent', async () => {
  await BookingsService.verifySessionOtp('user','booking',1,'1234','Daily note');
  expect(days[0].isCompleted).toBe(true); expect(days[1].isCompleted).toBe(false);
  expect(mockTx.serviceBooking.update).toHaveBeenCalledWith({ where: { id: 'booking' }, data: { completionOtp: '5678' } });
  await BookingsService.verifySessionOtp('user','booking',1,'1234');
  expect(mockTx.attendanceSession.update).toHaveBeenCalledTimes(1);
  await BookingsService.verifySessionOtp('user','booking',2,'5678');
  expect(days.every(d => d.isCompleted)).toBe(true);
});
test('a missing day cannot reuse a booking OTP to skip the plan', async () => {
  days[0].isCompleted = true; days[1].isCompleted = true;
  await expect(BookingsService.verifySessionOtp('user','booking',3,'1234')).rejects.toThrow('session for this day not found');
  expect(mockTx.attendanceSession.create).not.toHaveBeenCalled();
});
test.each(['PENDING','CANCELLED','REJECTED','EXPIRED'])('%s bookings cannot verify', async status => {
  booking.status = status;
  await expect(BookingsService.verifySessionOtp('user','booking',1,'1234')).rejects.toThrow('unavailable');
  expect(mockTx.attendanceSession.update).not.toHaveBeenCalled();
});
test('only the assigned provider can verify', async () => {
  booking.staffId = 'someone-else';
  await expect(BookingsService.verifySessionOtp('user','booking',1,'1234')).rejects.toThrow('not assigned');
});
test('original nursing requests enforce the same sequence', async () => {
  booking = null;
  mockTx.nursingRequest.findUnique.mockResolvedValue({ id: 'booking', nurseId: 'staff', status: 'IN_PROGRESS' });
  await expect(BookingsService.verifySessionOtp('user','booking',2,'5678')).rejects.toThrow('Verify day 1');
  expect(mockTx.attendanceSession.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ nursingRequestId: 'booking' }) }));
});
