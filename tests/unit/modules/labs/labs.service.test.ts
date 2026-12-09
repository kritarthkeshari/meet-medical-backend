import { Role, BookingStatus } from '@prisma/client';

const mockPrisma = {
  providerCollection: { findUnique: jest.fn().mockResolvedValue(null) },
  patientProfile: { findUnique: jest.fn() },
  vendorProfile: { findUnique: jest.fn() },
  labTestBooking: { create: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));

import { LabsService } from '../../../../src/modules/labs/labs.service';

describe('LabsService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('createBooking', () => {
    it('should reject non-patients', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue(null);
      await expect(LabsService.createBooking('user-1', {})).rejects.toThrow(/Only patients/);
    });

    it('should reject if vendor not found', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'p1' });
      mockPrisma.vendorProfile.findUnique.mockResolvedValue(null);
      await expect(LabsService.createBooking('user-1', { vendorId: 'v-bad' })).rejects.toThrow(/Lab vendor not found/);
    });

    it('should create lab booking', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'p1' });
      mockPrisma.labTestBooking.create.mockResolvedValue({ id: 'lb1', status: BookingStatus.PENDING });
      const result = await LabsService.createBooking('user-1', {
        testPackage: 'CBC', scheduledAt: new Date().toISOString(), amount: 500, sampleCollectionAddress: '123 St',
      });
      expect(result.status).toBe(BookingStatus.PENDING);
    });
  });

  describe('updateBookingStatus', () => {
    it('should reject patient non-cancel', async () => {
      mockPrisma.labTestBooking.findUnique.mockResolvedValue({ id: 'lb1', status: BookingStatus.PENDING });
      await expect(LabsService.updateBookingStatus('user-1', Role.PATIENT, 'lb1', BookingStatus.COMPLETED))
        .rejects.toThrow(/Patients can only cancel/);
    });
  });

  describe('uploadReport', () => {
    it('should reject if booking not found', async () => {
      mockPrisma.labTestBooking.findUnique.mockResolvedValue(null);
      await expect(LabsService.uploadReport('user-1', Role.VENDOR, 'lb1', 'http://report.pdf'))
        .rejects.toThrow(/not found/);
    });

    it('should reject patients from uploading reports', async () => {
      mockPrisma.labTestBooking.findUnique.mockResolvedValue({ id: 'lb1', vendorId: 'v1' });
      await expect(LabsService.uploadReport('user-1', Role.PATIENT, 'lb1', 'http://report.pdf'))
        .rejects.toThrow(/Only vendors and admins/);
    });

    it('should upload report and mark as COMPLETED', async () => {
      mockPrisma.labTestBooking.findUnique.mockResolvedValue({ id: 'lb1', vendorId: 'v1', isPaid: true, paymentStatus: 'PAID' });
      mockPrisma.vendorProfile.findUnique.mockResolvedValue({ id: 'v1' });
      mockPrisma.labTestBooking.update.mockResolvedValue({ id: 'lb1', reportUrl: 'http://report.pdf', status: BookingStatus.COMPLETED });

      const result = await LabsService.uploadReport('user-1', Role.VENDOR, 'lb1', 'http://report.pdf');
      expect(result.reportUrl).toBe('http://report.pdf');
      expect(result.status).toBe(BookingStatus.COMPLETED);
    });
  });
});
