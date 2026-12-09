import { Role, BookingStatus } from '@prisma/client';

const mockPrisma = {
  patientProfile: { findUnique: jest.fn() },
  vendorProfile: { findUnique: jest.fn() },
  pharmacyOrder: { create: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));

import { PharmacyService } from '../../../../src/modules/pharmacy/pharmacy.service';

describe('PharmacyService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('createOrder', () => {
    it('should reject non-patients', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue(null);
      await expect(PharmacyService.createOrder('user-1', {})).rejects.toThrow(/Only patients/);
    });

    it('should create order with PENDING status', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'p1' });
      mockPrisma.pharmacyOrder.create.mockResolvedValue({ id: 'ord-1', status: BookingStatus.PENDING });
      const result = await PharmacyService.createOrder('user-1', {
        items: [{ name: 'Aspirin' }], totalAmount: 200, deliveryAddress: '123 St',
      });
      expect(result.status).toBe(BookingStatus.PENDING);
    });
  });

  describe('updateOrderStatus', () => {
    it('should reject patient non-cancel status', async () => {
      mockPrisma.pharmacyOrder.findUnique.mockResolvedValue({ id: 'o1', status: BookingStatus.PENDING, patientId: 'p1' });
      await expect(PharmacyService.updateOrderStatus('user-1', Role.PATIENT, 'o1', BookingStatus.COMPLETED))
        .rejects.toThrow(/Patients can only cancel/);
    });

    it('should reject patient cancel of non-pending order', async () => {
      mockPrisma.pharmacyOrder.findUnique.mockResolvedValue({ id: 'o1', status: BookingStatus.ACCEPTED, patientId: 'p1' });
      await expect(PharmacyService.updateOrderStatus('user-1', Role.PATIENT, 'o1', BookingStatus.CANCELLED))
        .rejects.toThrow(/only be cancelled before/);
    });
  });

  describe('assignVendor', () => {
    it('should reject if order not found', async () => {
      mockPrisma.pharmacyOrder.findUnique.mockResolvedValue(null);
      await expect(PharmacyService.assignVendor('o1', 'v1')).rejects.toThrow(/not found/);
    });

    it('should reject double-assign', async () => {
      mockPrisma.pharmacyOrder.findUnique.mockResolvedValue({ id: 'o1', vendorId: 'v-existing' });
      await expect(PharmacyService.assignVendor('o1', 'v1')).rejects.toThrow(/already assigned/);
    });

    it('should reject if vendor not found', async () => {
      mockPrisma.pharmacyOrder.findUnique.mockResolvedValue({ id: 'o1', vendorId: null });
      mockPrisma.vendorProfile.findUnique.mockResolvedValue(null);
      await expect(PharmacyService.assignVendor('o1', 'v-invalid')).rejects.toThrow(/Vendor profile not found/);
    });
  });
});
