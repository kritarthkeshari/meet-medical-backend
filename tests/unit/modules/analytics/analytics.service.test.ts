const mockPrisma = {
  user: { count: jest.fn(), findMany: jest.fn(), groupBy: jest.fn() },
  patientProfile: { count: jest.fn() },
  staffProfile: { count: jest.fn(), findMany: jest.fn() },
  vendorProfile: { count: jest.fn() },
  serviceBooking: { count: jest.fn(), aggregate: jest.fn(), groupBy: jest.fn() },
  pharmacyOrder: { aggregate: jest.fn() },
  equipmentRental: { aggregate: jest.fn() },
  labTestBooking: { aggregate: jest.fn() },
  subscription: { count: jest.fn() },
  crmLead: { count: jest.fn() },
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));

import { AnalyticsService } from '../../../../src/modules/analytics/analytics.service';

describe('AnalyticsService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('getDashboardOverview', () => {
    it('should return all key metrics', async () => {
      mockPrisma.user.count.mockResolvedValue(100);
      mockPrisma.patientProfile.count.mockResolvedValue(60);
      mockPrisma.staffProfile.count.mockResolvedValueOnce(25).mockResolvedValueOnce(5);
      mockPrisma.vendorProfile.count.mockResolvedValueOnce(10).mockResolvedValueOnce(2);
      mockPrisma.serviceBooking.count.mockResolvedValueOnce(15).mockResolvedValueOnce(50);
      mockPrisma.subscription.count.mockResolvedValue(20);
      mockPrisma.crmLead.count.mockResolvedValue(8);

      const result = await AnalyticsService.getDashboardOverview();
      expect(result.totalUsers).toBe(100);
      expect(result.totalPatients).toBe(60);
      expect(result.completedBookings).toBe(50);
    });
  });

  describe('getRevenueAnalytics', () => {
    it('should aggregate revenue from all streams', async () => {
      mockPrisma.serviceBooking.aggregate.mockResolvedValue({ _sum: { amount: 50000 }, _count: { id: 40 }, _avg: { amount: 1250 } });
      mockPrisma.serviceBooking.groupBy.mockResolvedValue([{ paymentStatus: 'PAID', _count: { id: 40 }, _sum: { amount: 50000 } }]);
      mockPrisma.pharmacyOrder.aggregate.mockResolvedValue({ _sum: { totalAmount: 10000 }, _count: { id: 30 } });
      mockPrisma.equipmentRental.aggregate.mockResolvedValue({ _sum: { totalAmount: 5000 }, _count: { id: 10 } });
      mockPrisma.labTestBooking.aggregate.mockResolvedValue({ _sum: { amount: 8000 }, _count: { id: 16 } });

      const result = await AnalyticsService.getRevenueAnalytics(30);
      expect(result.serviceBookings.totalRevenue).toBe(50000);
      expect(result.pharmacyOrders.totalRevenue).toBe(10000);
      expect(result.equipmentRentals.totalRevenue).toBe(5000);
      expect(result.labTests.totalRevenue).toBe(8000);
    });
  });

  describe('getServiceAnalytics', () => {
    it('should calculate completion rates', async () => {
      mockPrisma.serviceBooking.groupBy
        .mockResolvedValueOnce([{ serviceType: 'DOCTOR_VISIT', _count: { id: 100 } }])
        .mockResolvedValueOnce([{ serviceType: 'DOCTOR_VISIT', _count: { id: 80 } }])
        .mockResolvedValueOnce([{ status: 'COMPLETED', _count: { id: 80 } }]);

      const result = await AnalyticsService.getServiceAnalytics();
      expect(result.byServiceType[0].completionRate).toBe(80);
    });
  });

  describe('getStaffPerformance', () => {
    it('should return ranked staff list', async () => {
      mockPrisma.staffProfile.findMany.mockResolvedValue([
        { id: 's1', user: { name: 'Dr. A', phone: '+1' }, staffType: 'DOCTOR', verificationStatus: 'APPROVED', rating: 4.5, walletBalance: 5000, isOnline: true, _count: { bookings: 50, reviews: 10 } },
      ]);

      const result = await AnalyticsService.getStaffPerformance();
      expect(result[0].rank).toBe(1);
      expect(result[0].completedBookings).toBe(50);
    });
  });

  describe('getUserGrowth', () => {
    it('should group registrations by date and role', async () => {
      const today = new Date().toISOString().split('T')[0];
      mockPrisma.user.findMany.mockResolvedValue([
        { createdAt: new Date(), role: 'PATIENT' },
        { createdAt: new Date(), role: 'STAFF' },
      ]);
      mockPrisma.user.groupBy.mockResolvedValue([
        { role: 'PATIENT', _count: { id: 1 } },
        { role: 'STAFF', _count: { id: 1 } },
      ]);

      const result = await AnalyticsService.getUserGrowth();
      expect(result.totalNewUsers).toBe(2);
      expect(result.dailyRegistrations).toHaveLength(1);
      expect(result.dailyRegistrations[0].patients).toBe(1);
    });
  });
});
