import prisma from '../../../utils/prisma';
import {
  BookingStatus,
  NursingRequestStatus,
  Prisma,
  StaffType,
  TransactionStatus,
  TransactionType,
} from '@prisma/client';
import { BadRequestError } from '../../../utils/errors';

export type StatsPeriod = 'week' | 'month' | 'all';

export interface ProviderStats {
  role: string;
  period: StatsPeriod;
  grossEarnings: number;
  totalBookings: number;
  completedBookings: number;
  completionRate: number;
  rating: number;
  reviewCount: number;
  todayCount: number;
  walletBalance: number;
  weeklyEarnings: number[];
  serviceRadiusKm: number | null;
  radiusLocked: boolean;
}

const EARNING_TYPES = [TransactionType.EARNING, TransactionType.BONUS];

function periodStart(period: StatsPeriod): Date | null {
  if (period === 'all') return null;
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (period === 'week' ? 6 : 29));
  return d;
}

function startOfToday(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * One dashboard endpoint for all five provider roles.
 *
 * Previously only nurses had an analytics endpoint, and it counted NursingRequest
 * rows only — so physiotherapists and caretakers, which reuse the nurse
 * controller, saw zeros. Here each role is counted against the tables its work
 * actually lands in, and nurse-family roles union both.
 */
export class PartnerDashboardService {
  static async getStats(userId: string, period: StatsPeriod = 'week'): Promise<ProviderStats> {
    const [staff, vendor] = await Promise.all([
      prisma.staffProfile.findUnique({
        where: { userId },
        select: {
          id: true,
          staffType: true,
          rating: true,
          walletBalance: true,
          serviceRadiusKm: true,
          radiusLockedByAdmin: true,
        },
      }),
      prisma.vendorProfile.findUnique({
        where: { userId },
        select: { id: true, businessType: true, walletBalance: true },
      }),
    ]);

    if (staff) return this.getStaffStats(staff, period);
    if (vendor) return this.getVendorStats(vendor, period);

    throw new BadRequestError('Dashboard stats are only available to staff and vendor accounts.');
  }

  private static async getStaffStats(
    staff: {
      id: string;
      staffType: StaffType;
      rating: number;
      walletBalance: Prisma.Decimal;
      serviceRadiusKm: number;
      radiusLockedByAdmin: boolean;
    },
    period: StatsPeriod
  ): Promise<ProviderStats> {
    const since = periodStart(period);
    const today = startOfToday();
    const dateFilter = since ? { gte: since } : undefined;

    const [earnings, weeklyEarnings, reviewAgg] = await Promise.all([
      this.sumEarnings({ staffProfileId: staff.id }, since),
      this.weeklyEarnings({ staffProfileId: staff.id }),
      prisma.review.aggregate({
        where: { staffProfileId: staff.id },
        _count: { _all: true },
        _avg: { rating: true },
      }),
    ]);

    let totalBookings = 0;
    let completedBookings = 0;
    let todayCount = 0;

    if (staff.staffType === StaffType.DOCTOR) {
      const where: Prisma.DoctorBookingWhereInput = {
        doctor: { staffProfileId: staff.id },
        ...(dateFilter ? { createdAt: dateFilter } : {}),
      };
      [totalBookings, completedBookings, todayCount] = await Promise.all([
        prisma.doctorBooking.count({ where }),
        prisma.doctorBooking.count({ where: { ...where, status: BookingStatus.COMPLETED } }),
        prisma.doctorBooking.count({
          where: { doctor: { staffProfileId: staff.id }, scheduledAt: { gte: today } },
        }),
      ]);
    } else {
      // Nurse, physiotherapist and caretaker work arrives through two independent
      // tables, so both are counted.
      const nursingWhere: Prisma.NursingRequestWhereInput = {
        nurseId: staff.id,
        ...(dateFilter ? { createdAt: dateFilter } : {}),
      };
      const bookingWhere: Prisma.ServiceBookingWhereInput = {
        staffId: staff.id,
        ...(dateFilter ? { createdAt: dateFilter } : {}),
      };

      const [nTotal, nDone, nToday, bTotal, bDone, bToday] = await Promise.all([
        prisma.nursingRequest.count({ where: nursingWhere }),
        prisma.nursingRequest.count({
          where: { ...nursingWhere, status: NursingRequestStatus.COMPLETED },
        }),
        prisma.nursingRequest.count({
          where: { nurseId: staff.id, scheduledAt: { gte: today } },
        }),
        prisma.serviceBooking.count({ where: bookingWhere }),
        prisma.serviceBooking.count({
          where: { ...bookingWhere, status: BookingStatus.COMPLETED },
        }),
        prisma.serviceBooking.count({
          where: { staffId: staff.id, scheduledAt: { gte: today } },
        }),
      ]);

      totalBookings = nTotal + bTotal;
      completedBookings = nDone + bDone;
      todayCount = nToday + bToday;
    }

    return {
      role: staff.staffType,
      period,
      grossEarnings: earnings,
      totalBookings,
      completedBookings,
      completionRate: this.rate(completedBookings, totalBookings),
      rating: reviewAgg._avg.rating ?? staff.rating,
      reviewCount: reviewAgg._count._all,
      todayCount,
      walletBalance: Number(staff.walletBalance),
      weeklyEarnings,
      serviceRadiusKm: staff.serviceRadiusKm,
      radiusLocked: staff.radiusLockedByAdmin,
    };
  }

  private static async getVendorStats(
    vendor: { id: string; businessType: string | null; walletBalance: Prisma.Decimal },
    period: StatsPeriod
  ): Promise<ProviderStats> {
    const since = periodStart(period);
    const today = startOfToday();
    const dateFilter = since ? { gte: since } : undefined;

    const isPharmacy = (vendor.businessType || '').toUpperCase().includes('PHARMACY');

    const [earnings, weeklyEarnings] = await Promise.all([
      this.sumEarnings({ vendorProfileId: vendor.id }, since),
      this.weeklyEarnings({ vendorProfileId: vendor.id }),
    ]);

    let totalBookings = 0;
    let completedBookings = 0;
    let todayCount = 0;

    if (isPharmacy) {
      const where: Prisma.PharmacyOrderWhereInput = {
        vendorId: vendor.id,
        ...(dateFilter ? { createdAt: dateFilter } : {}),
      };
      [totalBookings, completedBookings, todayCount] = await Promise.all([
        prisma.pharmacyOrder.count({ where }),
        prisma.pharmacyOrder.count({ where: { ...where, status: BookingStatus.COMPLETED } }),
        prisma.pharmacyOrder.count({ where: { vendorId: vendor.id, createdAt: { gte: today } } }),
      ]);
    } else {
      const where: Prisma.LabTestBookingWhereInput = {
        vendorId: vendor.id,
        ...(dateFilter ? { createdAt: dateFilter } : {}),
      };
      [totalBookings, completedBookings, todayCount] = await Promise.all([
        prisma.labTestBooking.count({ where }),
        prisma.labTestBooking.count({ where: { ...where, status: BookingStatus.COMPLETED } }),
        prisma.labTestBooking.count({
          where: { vendorId: vendor.id, scheduledAt: { gte: today } },
        }),
      ]);
    }

    return {
      role: isPharmacy ? 'PHARMACY' : 'LAB',
      period,
      grossEarnings: earnings,
      totalBookings,
      completedBookings,
      completionRate: this.rate(completedBookings, totalBookings),
      // Vendors are not rated today; the app reads 0 as "no ratings yet".
      rating: 0,
      reviewCount: 0,
      todayCount,
      walletBalance: Number(vendor.walletBalance),
      weeklyEarnings,
      serviceRadiusKm: null,
      radiusLocked: false,
    };
  }

  private static async sumEarnings(
    owner: Prisma.WalletTransactionWhereInput,
    since: Date | null
  ): Promise<number> {
    const agg = await prisma.walletTransaction.aggregate({
      where: {
        ...owner,
        type: { in: EARNING_TYPES },
        status: TransactionStatus.COMPLETED,
        ...(since ? { createdAt: { gte: since } } : {}),
      },
      _sum: { amount: true },
    });
    return Number(agg._sum.amount ?? 0);
  }

  /** Seven daily buckets, oldest first — the dashboard bar chart. */
  private static async weeklyEarnings(
    owner: Prisma.WalletTransactionWhereInput
  ): Promise<number[]> {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 6);

    const transactions = await prisma.walletTransaction.findMany({
      where: {
        ...owner,
        type: { in: EARNING_TYPES },
        status: TransactionStatus.COMPLETED,
        createdAt: { gte: start },
      },
      select: { amount: true, createdAt: true },
    });

    const buckets: number[] = new Array(7).fill(0);
    const dayMs = 24 * 60 * 60 * 1000;
    for (const t of transactions) {
      const i = Math.floor((t.createdAt.getTime() - start.getTime()) / dayMs);
      if (i >= 0 && i < 7) buckets[i] += Number(t.amount);
    }
    return buckets.map((v) => Math.round(v * 100) / 100);
  }

  private static rate(done: number, total: number): number {
    if (total === 0) return 0;
    return Math.round((done / total) * 1000) / 10;
  }
}

export default PartnerDashboardService;
