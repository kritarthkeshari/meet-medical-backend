import { Role, BookingStatus, VerificationStatus, TransactionType, TransactionStatus, ServiceType } from '@prisma/client';

const mockPrisma = {
  patientProfile: { findUnique: jest.fn() },
  staffProfile: { findUnique: jest.fn(), update: jest.fn() },
  serviceBooking: { create: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
  walletTransaction: { create: jest.fn() },
  attendanceSession: { findMany: jest.fn().mockResolvedValue([]) },
  $transaction: jest.fn(),
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../../src/utils/pricing', () => ({
  calculateBookingAmount: jest.fn().mockReturnValue(1200),
  calculateHaversineDistance: jest.fn().mockReturnValue(1),
}));
jest.mock('../../../../src/utils/booking-sync.util', () => ({
  syncBookingStatus: jest.fn(),
  syncBookingSchedule: jest.fn(),
  releaseBooking: jest.fn(),
}));
jest.mock('../../../../src/modules/locations/serviceability.service', () => ({
  __esModule: true,
  default: { assertServiceable: jest.fn() },
}));
jest.mock('../../../../src/modules/wallet/wallet.service', () => ({
  WalletService: { creditEarning: jest.fn() },
}));

import { BookingsService } from '../../../../src/modules/bookings/bookings.service';
import { WalletService } from '../../../../src/modules/wallet/wallet.service';

describe('BookingsService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('createBooking', () => {
    it('should reject if user has no patient profile', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue(null);
      await expect(BookingsService.createBooking('user-1', { serviceType: ServiceType.DOCTOR_VISIT }))
        .rejects.toThrow(/Only patients/);
    });

    it('should create a PENDING booking with server-calculated amount', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'patient-1', userId: 'user-1' });
      mockPrisma.serviceBooking.create.mockResolvedValue({
        id: 'booking-1',
        patientId: 'patient-1',
        serviceType: ServiceType.DOCTOR_VISIT,
        status: BookingStatus.PENDING,
        amount: 1200,
      });

      const result = await BookingsService.createBooking('user-1', {
        serviceType: ServiceType.DOCTOR_VISIT,
        scheduledAt: new Date().toISOString(),
        startLocationLat: 12.97,
        startLocationLng: 77.59,
      });

      expect(result.status).toBe(BookingStatus.PENDING);
      expect(mockPrisma.serviceBooking.create).toHaveBeenCalled();
    });
  });

  describe('getBookings', () => {
    it('should return patient own bookings for PATIENT role', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'patient-1' });
      mockPrisma.serviceBooking.findMany.mockResolvedValue([{ id: 'b1' }]);
      const result = await BookingsService.getBookings('user-1', Role.PATIENT);
      expect(result).toHaveLength(1);
    });

    it('should throw if patient profile not found', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue(null);
      await expect(BookingsService.getBookings('user-1', Role.PATIENT))
        .rejects.toThrow(/Patient profile not found/);
    });

    it('should return assigned + pending bookings for STAFF role', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 'staff-1' });
      mockPrisma.serviceBooking.findMany.mockResolvedValue([{ id: 'b1' }, { id: 'b2' }]);
      const result = await BookingsService.getBookings('user-2', Role.STAFF);
      expect(result).toHaveLength(2);
    });

    it('should return all bookings for ADMIN role', async () => {
      mockPrisma.serviceBooking.findMany.mockResolvedValue([{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }]);
      const result = await BookingsService.getBookings('admin-1', Role.ADMIN);
      expect(result).toHaveLength(3);
    });

    it('should return empty array for VENDOR role', async () => {
      // Pinned explicitly: clearMocks resets calls but not implementations, so
      // the previous test's resolved value would otherwise leak in here.
      mockPrisma.serviceBooking.findMany.mockResolvedValue([]);
      const result = await BookingsService.getBookings('vendor-1', Role.VENDOR);
      expect(result).toEqual([]);
    });
  });

  describe('acceptBooking', () => {
    it('should reject if user is not staff', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue(null);
      await expect(BookingsService.acceptBooking('user-1', 'booking-1'))
        .rejects.toThrow(/Only healthcare staff/);
    });

    it('should reject if staff is not APPROVED', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 's1', verificationStatus: VerificationStatus.PENDING });
      await expect(BookingsService.acceptBooking('user-1', 'booking-1'))
        .rejects.toThrow(/approved by an Admin/);
    });

    it('should reject if booking is not found', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 's1', verificationStatus: VerificationStatus.APPROVED });
      mockPrisma.serviceBooking.findUnique.mockResolvedValue(null);
      await expect(BookingsService.acceptBooking('user-1', 'booking-1'))
        .rejects.toThrow(/Booking not found/);
    });

    it('should reject if booking is not paid', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 's1', verificationStatus: VerificationStatus.APPROVED });
      mockPrisma.serviceBooking.findUnique.mockResolvedValue({ id: 'b1', isPaid: false, status: BookingStatus.PENDING, staffId: null });
      await expect(BookingsService.acceptBooking('user-1', 'b1'))
        .rejects.toThrow(/Payment has not been completed/);
    });

    it('should reject if booking is already accepted', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 's1', verificationStatus: VerificationStatus.APPROVED });
      mockPrisma.serviceBooking.findUnique.mockResolvedValue({ id: 'b1', isPaid: true, status: BookingStatus.ACCEPTED, staffId: 's2' });
      await expect(BookingsService.acceptBooking('user-1', 'b1'))
        .rejects.toThrow(/no longer available/);
    });

    it('should accept valid paid pending booking', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 's1', verificationStatus: VerificationStatus.APPROVED });
      mockPrisma.serviceBooking.findUnique.mockResolvedValue({ id: 'b1', isPaid: true, status: BookingStatus.PENDING, staffId: null });
      mockPrisma.serviceBooking.update.mockResolvedValue({ id: 'b1', status: BookingStatus.ACCEPTED, staffId: 's1' });

      const result = await BookingsService.acceptBooking('user-1', 'b1');
      expect(result.status).toBe(BookingStatus.ACCEPTED);
      expect(result.staffId).toBe('s1');
    });
  });

  describe('updateStatus', () => {
    it('should reject patient trying non-CANCEL status', async () => {
      mockPrisma.serviceBooking.findUnique.mockResolvedValue({ id: 'b1', status: BookingStatus.PENDING, staff: null });
      await expect(BookingsService.updateStatus('user-1', Role.PATIENT, 'b1', BookingStatus.COMPLETED))
        .rejects.toThrow(/Patients can only cancel/);
    });

    it('should reject patient cancelling non-PENDING booking', async () => {
      mockPrisma.serviceBooking.findUnique.mockResolvedValue({ id: 'b1', status: BookingStatus.ACCEPTED, staff: null });
      await expect(BookingsService.updateStatus('user-1', Role.PATIENT, 'b1', BookingStatus.CANCELLED))
        .rejects.toThrow(/only be cancelled before/);
    });

    it('should reject staff updating another staffs booking', async () => {
      mockPrisma.serviceBooking.findUnique.mockResolvedValue({
        id: 'b1', status: BookingStatus.ACCEPTED, staff: { id: 's2', userId: 'other-user' }, staffId: 's2',
      });
      await expect(BookingsService.updateStatus('user-1', Role.STAFF, 'b1', BookingStatus.ON_THE_WAY))
        .rejects.toThrow(/assigned to you/);
    });

    it('should process 80% commission payout on COMPLETED', async () => {
      mockPrisma.serviceBooking.findUnique.mockResolvedValue({
        id: 'b1', status: BookingStatus.IN_PROGRESS, staffId: 's1',
        amount: 1200, staff: { id: 's1', userId: 'user-1' },
      });
      mockPrisma.serviceBooking.update.mockResolvedValue({ id: 'b1', status: BookingStatus.COMPLETED });

      const result = await BookingsService.updateStatus('user-1', Role.STAFF, 'b1', BookingStatus.COMPLETED);

      expect(result.status).toBe(BookingStatus.COMPLETED);
      // The payout is delegated to WalletService so the balance column and the
      // ledger row move together and a retried completion cannot pay twice.
      expect(WalletService.creditEarning).toHaveBeenCalledWith({
        ownerType: 'STAFF',
        ownerId: 's1',
        amount: 960,
        domain: 'SERVICE_BOOKING',
        refId: 'b1',
      });
    });
  });
});
