import { ServiceType } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';

export class AnalyticsService {
  /**
   * Dashboard overview: key metrics at a glance.
   */
  static async getDashboardOverview() {
    const [
      totalUsers,
      totalPatients,
      totalStaff,
      totalVendors,
      activeBookings,
      completedBookings,
      pendingStaffApprovals,
      pendingVendorApprovals,
      totalSubscriptions,
      totalLeads,
    ] = await Promise.all([
      prisma.user.count(),
      prisma.patientProfile.count(),
      prisma.staffProfile.count(),
      prisma.vendorProfile.count(),
      prisma.serviceBooking.count({ where: { status: { in: ['PENDING', 'ACCEPTED', 'ON_THE_WAY', 'IN_PROGRESS'] } } }),
      prisma.serviceBooking.count({ where: { status: 'COMPLETED' } }),
      prisma.staffProfile.count({ where: { verificationStatus: 'PENDING' } }),
      prisma.vendorProfile.count({ where: { approvalStatus: 'PENDING' } }),
      prisma.subscription.count({ where: { isActive: true } }),
      prisma.crmLead.count({ where: { status: 'NEW' } }),
    ]);

    return {
      totalUsers,
      totalPatients,
      totalStaff,
      totalVendors,
      activeBookings,
      completedBookings,
      pendingStaffApprovals,
      pendingVendorApprovals,
      totalActiveSubscriptions: totalSubscriptions,
      newLeads: totalLeads,
    };
  }

  /**
   * Revenue analytics: total revenue, breakdown by payment status, and daily trends.
   */
  static async getRevenueAnalytics(days: number = 30) {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    // Total revenue from paid bookings
    const paidBookings = await prisma.serviceBooking.aggregate({
      where: {
        paymentStatus: 'PAID',
        createdAt: { gte: startDate },
      },
      _sum: { amount: true },
      _count: { id: true },
      _avg: { amount: true },
    });

    // Payment status breakdown
    const paymentBreakdown = await prisma.serviceBooking.groupBy({
      by: ['paymentStatus'],
      where: { createdAt: { gte: startDate } },
      _count: { id: true },
      _sum: { amount: true },
    });

    // Pharmacy revenue
    const pharmacyRevenue = await prisma.pharmacyOrder.aggregate({
      where: { createdAt: { gte: startDate } },
      _sum: { totalAmount: true },
      _count: { id: true },
    });

    // Equipment revenue
    const equipmentRevenue = await prisma.equipmentRental.aggregate({
      where: { createdAt: { gte: startDate } },
      _sum: { totalAmount: true },
      _count: { id: true },
    });

    // Lab revenue. Lab tests are booked as ServiceBookings of type LAB_TEST —
    // the same row every other service uses — so counting them here used to
    // read an empty table and report zero however many were booked.
    const labRevenue = await prisma.serviceBooking.aggregate({
      where: { serviceType: ServiceType.LAB_TEST, createdAt: { gte: startDate } },
      _sum: { amount: true },
      _count: { id: true },
    });

    return {
      period: `Last ${days} days`,
      serviceBookings: {
        totalRevenue: paidBookings._sum.amount || 0,
        totalBookings: paidBookings._count.id,
        averageBookingValue: paidBookings._avg.amount || 0,
      },
      pharmacyOrders: {
        totalRevenue: pharmacyRevenue._sum.totalAmount || 0,
        totalOrders: pharmacyRevenue._count.id,
      },
      equipmentRentals: {
        totalRevenue: equipmentRevenue._sum.totalAmount || 0,
        totalRentals: equipmentRevenue._count.id,
      },
      labTests: {
        totalRevenue: labRevenue._sum.amount || 0,
        totalBookings: labRevenue._count.id,
      },
      paymentStatusBreakdown: paymentBreakdown.map((p) => ({
        status: p.paymentStatus,
        count: p._count.id,
        totalAmount: p._sum.amount || 0,
      })),
    };
  }

  /**
   * Service analytics: booking counts and completion rates per service type.
   */
  static async getServiceAnalytics() {
    const byServiceType = await prisma.serviceBooking.groupBy({
      by: ['serviceType'],
      _count: { id: true },
    });

    const completedByServiceType = await prisma.serviceBooking.groupBy({
      by: ['serviceType'],
      where: { status: 'COMPLETED' },
      _count: { id: true },
    });

    const completedMap = new Map(
      completedByServiceType.map((c) => [c.serviceType, c._count.id])
    );

    const statusBreakdown = await prisma.serviceBooking.groupBy({
      by: ['status'],
      _count: { id: true },
    });

    return {
      byServiceType: byServiceType.map((s) => ({
        serviceType: s.serviceType,
        totalBookings: s._count.id,
        completedBookings: completedMap.get(s.serviceType) || 0,
        completionRate: s._count.id > 0
          ? Math.round(((completedMap.get(s.serviceType) || 0) / s._count.id) * 100)
          : 0,
      })),
      statusBreakdown: statusBreakdown.map((s) => ({
        status: s.status,
        count: s._count.id,
      })),
    };
  }

  /**
   * Staff performance: top staff by completed bookings, ratings, and earnings.
   */
  static async getStaffPerformance(limit: number = 20) {
    const topStaffByBookings = await prisma.staffProfile.findMany({
      include: {
        user: { select: { name: true, phone: true } },
        _count: {
          select: {
            bookings: { where: { status: 'COMPLETED' } },
            reviews: { where: { status: 'APPROVED' } },
          },
        },
      },
      orderBy: {
        bookings: { _count: 'desc' },
      },
      take: limit,
    });

    return topStaffByBookings.map((staff, index) => ({
      rank: index + 1,
      staffId: staff.id,
      name: staff.user.name,
      phone: staff.user.phone,
      staffType: staff.staffType,
      verificationStatus: staff.verificationStatus,
      rating: staff.rating,
      walletBalance: staff.walletBalance,
      completedBookings: staff._count.bookings,
      approvedReviews: staff._count.reviews,
      isOnline: staff.isOnline,
    }));
  }

  /**
   * User growth: registration trends over recent days.
   */
  static async getUserGrowth(days: number = 30) {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    // Get daily user registration counts using raw query
    const users = await prisma.user.findMany({
      where: { createdAt: { gte: startDate } },
      select: { createdAt: true, role: true },
      orderBy: { createdAt: 'asc' },
    });

    // Group by date
    const dailyCounts: Record<string, { total: number; patients: number; staff: number; vendors: number }> = {};

    users.forEach((user) => {
      const dateKey = user.createdAt.toISOString().split('T')[0];
      if (!dailyCounts[dateKey]) {
        dailyCounts[dateKey] = { total: 0, patients: 0, staff: 0, vendors: 0 };
      }
      dailyCounts[dateKey].total++;
      if (user.role === 'PATIENT') dailyCounts[dateKey].patients++;
      else if (user.role === 'STAFF') dailyCounts[dateKey].staff++;
      else if (user.role === 'VENDOR') dailyCounts[dateKey].vendors++;
    });

    // Role distribution
    const roleDistribution = await prisma.user.groupBy({
      by: ['role'],
      _count: { id: true },
    });

    return {
      period: `Last ${days} days`,
      totalNewUsers: users.length,
      dailyRegistrations: Object.entries(dailyCounts).map(([date, counts]) => ({
        date,
        ...counts,
      })),
      roleDistribution: roleDistribution.map((r) => ({
        role: r.role,
        count: r._count.id,
      })),
    };
  }
}
