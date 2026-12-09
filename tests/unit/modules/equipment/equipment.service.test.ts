import { Role, BookingStatus } from '@prisma/client';

const mockPrisma = {
  patientProfile: { findUnique: jest.fn() },
  vendorProfile: { findUnique: jest.fn() },
  equipmentRental: { create: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));

import { EquipmentService } from '../../../../src/modules/equipment/equipment.service';

describe('EquipmentService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('createRental', () => {
    it('should reject non-patients', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue(null);
      await expect(EquipmentService.createRental('user-1', {})).rejects.toThrow(/Only patients/);
    });

    it('should reject if vendor not found', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'p1' });
      mockPrisma.vendorProfile.findUnique.mockResolvedValue(null);
      await expect(EquipmentService.createRental('user-1', { vendorId: 'v-invalid' }))
        .rejects.toThrow(/vendor not found/);
    });

    it('should auto-calculate totalAmount from dates', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'p1' });
      mockPrisma.vendorProfile.findUnique.mockResolvedValue({ id: 'v1' });
      mockPrisma.equipmentRental.create.mockImplementation(({ data }: any) => Promise.resolve({ id: 'r1', ...data }));

      const startDate = new Date('2026-01-01');
      const endDate = new Date('2026-01-11'); // 10 days
      await EquipmentService.createRental('user-1', {
        vendorId: 'v1', equipmentName: 'Wheelchair', dailyRate: 100,
        rentalStartDate: startDate.toISOString(), rentalEndDate: endDate.toISOString(),
        deliveryAddress: '123 St',
      });

      expect(mockPrisma.equipmentRental.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ totalAmount: 1000 }) })
      );
    });
  });

  describe('returnEquipment', () => {
    it('should reject if rental not found', async () => {
      mockPrisma.equipmentRental.findUnique.mockResolvedValue(null);
      await expect(EquipmentService.returnEquipment('user-1', Role.PATIENT, 'r1')).rejects.toThrow(/not found/);
    });

    it('should reject if rental not in active state', async () => {
      mockPrisma.equipmentRental.findUnique.mockResolvedValue({ id: 'r1', status: BookingStatus.COMPLETED });
      await expect(EquipmentService.returnEquipment('user-1', Role.PATIENT, 'r1'))
        .rejects.toThrow(/active rentals/);
    });

    it('should calculate final amount and mark as COMPLETED', async () => {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - 5); // 5 days ago
      mockPrisma.equipmentRental.findUnique.mockResolvedValue({
        id: 'r1', status: BookingStatus.IN_PROGRESS, patientId: 'p1', dailyRate: 100,
        rentalStartDate: startDate,
      });
      mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'p1' });
      mockPrisma.equipmentRental.update.mockImplementation(({ data }: any) => Promise.resolve({ id: 'r1', ...data }));

      const result = await EquipmentService.returnEquipment('user-1', Role.PATIENT, 'r1');
      expect(result.status).toBe(BookingStatus.COMPLETED);
      expect(result.totalAmount).toBeGreaterThanOrEqual(500); // 5 or 6 days * 100
    });
  });
});
