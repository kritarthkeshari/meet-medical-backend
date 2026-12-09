import { Prisma } from '@prisma/client';

import prisma from '../../utils/prisma';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import SettingsService from '../settings/settings.service';

/**
 * The referral programme, as the admin desk works with it.
 *
 * There is no "referral" table: a referral is a user carrying someone else's
 * code in `referredBy`. That is the record the signup writes, so it is the one
 * read here rather than a second copy that could disagree with it. Everything
 * below joins from that: the code gives the referrer, the reward rows give the
 * points, and the patient wallet gives the money.
 *
 * "Converted" means the referred patient went on to book something. A referral
 * that never books costs money and returns none, so the desk needs the two
 * numbers apart rather than one total that flatters the programme.
 */

export const REFERRAL_SETTING_KEYS = {
  enabled: 'REFERRAL_ENABLED',
  referrerAmount: 'REFERRAL_REFERRER_AMOUNT',
  refereeAmount: 'REFERRAL_REFEREE_AMOUNT',
  referrerPoints: 'REFERRAL_REFERRER_POINTS',
  refereePoints: 'REFERRAL_REFEREE_POINTS',
  maxUsages: 'REFERRAL_MAX_USAGES',
} as const;

export interface ReferralSettings {
  enabled: boolean;
  referrerAmount: number;
  refereeAmount: number;
  referrerPoints: number;
  refereePoints: number;
  maxUsages: number;
}

const DEFAULTS: ReferralSettings = {
  enabled: true,
  referrerAmount: 100,
  refereeAmount: 50,
  referrerPoints: 100,
  refereePoints: 50,
  maxUsages: 50,
};

const numberOr = (value: unknown, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export class ReferralsAdminService {
  /** What the programme pays, and whether it is running at all. */
  static async getSettings(): Promise<ReferralSettings> {
    const values = await SettingsService.getMany(Object.values(REFERRAL_SETTING_KEYS));
    return {
      enabled: String(values[REFERRAL_SETTING_KEYS.enabled] ?? 'true') !== 'false',
      referrerAmount: numberOr(values[REFERRAL_SETTING_KEYS.referrerAmount], DEFAULTS.referrerAmount),
      refereeAmount: numberOr(values[REFERRAL_SETTING_KEYS.refereeAmount], DEFAULTS.refereeAmount),
      referrerPoints: numberOr(values[REFERRAL_SETTING_KEYS.referrerPoints], DEFAULTS.referrerPoints),
      refereePoints: numberOr(values[REFERRAL_SETTING_KEYS.refereePoints], DEFAULTS.refereePoints),
      maxUsages: Math.max(1, numberOr(values[REFERRAL_SETTING_KEYS.maxUsages], DEFAULTS.maxUsages)),
    };
  }

  /**
   * Changes what the programme pays.
   *
   * Only what is sent is changed, and every figure is checked before anything
   * is written — a typo that pays ₹10,000 a referral should not be one keypress
   * away.
   */
  static async updateSettings(input: Partial<ReferralSettings>): Promise<ReferralSettings> {
    const writes: { key: string; value: string }[] = [];

    const money = (value: unknown, label: string): string => {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) throw new BadRequestError(`${label} has to be zero or more.`);
      if (n > 10_000) throw new BadRequestError(`${label} looks wrong — ₹${n} per referral. Keep it under ₹10,000.`);
      return String(Math.round(n));
    };

    if (input.enabled !== undefined) {
      writes.push({ key: REFERRAL_SETTING_KEYS.enabled, value: input.enabled ? 'true' : 'false' });
    }
    if (input.referrerAmount !== undefined) {
      writes.push({ key: REFERRAL_SETTING_KEYS.referrerAmount, value: money(input.referrerAmount, 'The referrer reward') });
    }
    if (input.refereeAmount !== undefined) {
      writes.push({ key: REFERRAL_SETTING_KEYS.refereeAmount, value: money(input.refereeAmount, 'The joining reward') });
    }
    if (input.referrerPoints !== undefined) {
      writes.push({ key: REFERRAL_SETTING_KEYS.referrerPoints, value: money(input.referrerPoints, 'Referrer points') });
    }
    if (input.refereePoints !== undefined) {
      writes.push({ key: REFERRAL_SETTING_KEYS.refereePoints, value: money(input.refereePoints, 'Joining points') });
    }
    if (input.maxUsages !== undefined) {
      const n = Number(input.maxUsages);
      if (!Number.isInteger(n) || n < 1) throw new BadRequestError('A code has to allow at least one use.');
      writes.push({ key: REFERRAL_SETTING_KEYS.maxUsages, value: String(n) });
    }

    for (const write of writes) {
      await SettingsService.set(write.key, write.value);
    }
    return this.getSettings();
  }

  /**
   * The programme at a glance, over the last [days] days.
   *
   * Signups and conversions are counted over the window; money paid is counted
   * from the wallet, which is what actually left the business.
   */
  static async overview(days = 30) {
    const since = new Date(Date.now() - days * 86_400_000);

    const [codes, activeCodes, referredTotal, referredInWindow, rewardPoints, walletPaid] = await Promise.all([
      prisma.referralCode.count(),
      prisma.referralCode.count({ where: { isActive: true, usageCount: { gt: 0 } } }),
      prisma.user.count({ where: { referredBy: { not: null } } }),
      prisma.user.count({ where: { referredBy: { not: null }, createdAt: { gte: since } } }),
      prisma.referralReward.aggregate({ _sum: { points: true }, _count: { _all: true } }),
      prisma.patientWalletTransaction.aggregate({
        where: { type: 'REFERRAL_REWARD' },
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ]);

    // Referred patients who went on to book. Counted from the bookings rather
    // than a flag, so it cannot drift.
    const referredUsers = await prisma.user.findMany({
      where: { referredBy: { not: null } },
      select: { id: true, createdAt: true, patientProfile: { select: { id: true } } },
    });
    const patientIds = referredUsers.map((u) => u.patientProfile?.id).filter((id): id is string => !!id);

    const [bookedService, bookedDoctor, bookedNursing] = await Promise.all([
      patientIds.length
        ? prisma.serviceBooking.groupBy({ by: ['patientId'], where: { patientId: { in: patientIds } } })
        : Promise.resolve([] as { patientId: string }[]),
      patientIds.length
        ? prisma.doctorBooking.groupBy({ by: ['patientId'], where: { patientId: { in: patientIds } } })
        : Promise.resolve([] as { patientId: string }[]),
      patientIds.length
        ? prisma.nursingRequest.groupBy({ by: ['patientId'], where: { patientId: { in: patientIds } } })
        : Promise.resolve([] as { patientId: string }[]),
    ]);
    const converted = new Set<string>([
      ...bookedService.map((b) => b.patientId),
      ...bookedDoctor.map((b) => b.patientId),
      ...bookedNursing.map((b) => b.patientId),
    ]);

    // Who brings people in. Ordered by how many actually signed up with the
    // code, not by how many codes were handed out.
    const top = await prisma.referralCode.findMany({
      where: { usageCount: { gt: 0 } },
      orderBy: { usageCount: 'desc' },
      take: 10,
      include: { user: { select: { id: true, name: true, phone: true, role: true } } },
    });

    // Signups per day across the window, for the trend line.
    const daily = await prisma.$queryRaw<{ day: Date; count: bigint }[]>`
      SELECT date_trunc('day', "createdAt") AS day, COUNT(*)::bigint AS count
      FROM "users"
      WHERE "referredBy" IS NOT NULL AND "createdAt" >= ${since}
      GROUP BY day
      ORDER BY day ASC
    `;

    return {
      period: { days, since },
      codes: { total: codes, activeWithUse: activeCodes },
      referrals: {
        total: referredTotal,
        inPeriod: referredInWindow,
        converted: converted.size,
        conversionRate: referredTotal === 0 ? 0 : Math.round((converted.size / referredTotal) * 100),
      },
      rewards: {
        points: rewardPoints._sum.points ?? 0,
        payouts: rewardPoints._count._all,
        amountPaid: Number(walletPaid._sum.amount ?? 0),
        walletCredits: walletPaid._count._all,
      },
      topReferrers: top.map((code) => ({
        codeId: code.id,
        code: code.code,
        userId: code.user.id,
        name: code.user.name,
        phone: code.user.phone,
        role: code.user.role,
        signups: code.usageCount,
        maxUsages: code.maxUsages,
        isActive: code.isActive,
      })),
      trend: daily.map((row) => ({ date: row.day, count: Number(row.count) })),
    };
  }

  /**
   * Every referral: who invited whom, when, and what came of it.
   *
   * A row is a referred user, because that is the thing that exists. The
   * referrer is resolved from the code they signed up with.
   */
  static async listReferrals(filters: {
    search?: string;
    converted?: 'ALL' | 'YES' | 'NO';
    page?: number;
    pageSize?: number;
  } = {}) {
    const page = Math.max(1, filters.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 25));

    const where: Prisma.UserWhereInput = { referredBy: { not: null } };
    if (filters.search?.trim()) {
      const search = filters.search.trim();
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search } },
        { referredBy: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [rows, total] = await Promise.all([
      prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          name: true,
          phone: true,
          createdAt: true,
          referredBy: true,
          referralPoints: true,
          patientProfile: { select: { id: true } },
        },
      }),
      prisma.user.count({ where }),
    ]);

    const codes = await prisma.referralCode.findMany({
      where: { code: { in: rows.map((r) => r.referredBy!).filter(Boolean) } },
      include: { user: { select: { id: true, name: true, phone: true } } },
    });
    const byCode = new Map(codes.map((c) => [c.code, c]));

    const patientIds = rows.map((r) => r.patientProfile?.id).filter((id): id is string => !!id);
    const [services, doctors, nursing, wallets] = await Promise.all([
      patientIds.length
        ? prisma.serviceBooking.groupBy({ by: ['patientId'], where: { patientId: { in: patientIds } }, _count: { _all: true }, _sum: { amount: true } })
        : Promise.resolve([] as any[]),
      patientIds.length
        ? prisma.doctorBooking.groupBy({ by: ['patientId'], where: { patientId: { in: patientIds } }, _count: { _all: true }, _sum: { amount: true } })
        : Promise.resolve([] as any[]),
      patientIds.length
        ? prisma.nursingRequest.groupBy({ by: ['patientId'], where: { patientId: { in: patientIds } }, _count: { _all: true }, _sum: { estimatedPrice: true } })
        : Promise.resolve([] as any[]),
      prisma.patientWalletTransaction.groupBy({
        by: ['walletId'],
        where: { type: 'REFERRAL_REWARD', wallet: { userId: { in: rows.map((r) => r.id) } } },
        _sum: { amount: true },
      }),
    ]);

    const bookingsFor = (patientId?: string) => {
      if (!patientId) return { count: 0, value: 0 };
      const s = services.find((x: any) => x.patientId === patientId);
      const d = doctors.find((x: any) => x.patientId === patientId);
      const n = nursing.find((x: any) => x.patientId === patientId);
      return {
        count: (s?._count?._all ?? 0) + (d?._count?._all ?? 0) + (n?._count?._all ?? 0),
        value:
          Number(s?._sum?.amount ?? 0) + Number(d?._sum?.amount ?? 0) + Number(n?._sum?.estimatedPrice ?? 0),
      };
    };
    // walletId → userId, so each row can be credited to the right person.
    const walletOwners = await prisma.patientWallet.findMany({
      where: { id: { in: wallets.map((w: any) => w.walletId) } },
      select: { id: true, userId: true },
    });
    const ownerOf = new Map(walletOwners.map((w) => [w.id, w.userId]));
    const walletFor = (userId: string) =>
      Number(wallets.find((w: any) => ownerOf.get(w.walletId) === userId)?._sum?.amount ?? 0);

    const items = rows
      .map((row) => {
        const code = byCode.get(row.referredBy!);
        const bookings = bookingsFor(row.patientProfile?.id);
        return {
          id: row.id,
          joinedAt: row.createdAt,
          code: row.referredBy,
          referee: { id: row.id, name: row.name, phone: row.phone, points: row.referralPoints },
          referrer: code
            ? { id: code.user.id, name: code.user.name, phone: code.user.phone }
            : null,
          bookings: bookings.count,
          bookingValue: bookings.value,
          converted: bookings.count > 0,
          rewardPaid: walletFor(row.id),
        };
      })
      .filter((item) => {
        if (filters.converted === 'YES') return item.converted;
        if (filters.converted === 'NO') return !item.converted;
        return true;
      });

    return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
  }

  /** Every code, with how much use it has had. */
  static async listCodes(filters: { search?: string; active?: 'ALL' | 'YES' | 'NO' } = {}) {
    const where: Prisma.ReferralCodeWhereInput = {};
    if (filters.active === 'YES') where.isActive = true;
    if (filters.active === 'NO') where.isActive = false;
    if (filters.search?.trim()) {
      const search = filters.search.trim();
      where.OR = [
        { code: { contains: search, mode: 'insensitive' } },
        { user: { name: { contains: search, mode: 'insensitive' } } },
        { user: { phone: { contains: search } } },
      ];
    }

    const codes = await prisma.referralCode.findMany({
      where,
      orderBy: [{ usageCount: 'desc' }, { createdAt: 'desc' }],
      take: 300,
      include: { user: { select: { id: true, name: true, phone: true, role: true } } },
    });

    const paid = await prisma.referralReward.groupBy({
      by: ['referralCodeId'],
      where: { referralCodeId: { in: codes.map((c) => c.id) } },
      _sum: { points: true },
    });

    return codes.map((code) => ({
      id: code.id,
      code: code.code,
      createdAt: code.createdAt,
      usageCount: code.usageCount,
      maxUsages: code.maxUsages,
      isActive: code.isActive,
      pointsAwarded: Number(paid.find((p) => p.referralCodeId === code.id)?._sum?.points ?? 0),
      owner: { id: code.user.id, name: code.user.name, phone: code.user.phone, role: code.user.role },
    }));
  }

  /**
   * Turns a code off, or changes how many times it may be used.
   *
   * Switching a code off stops new signups using it; it never touches rewards
   * already given, which belong to people who did nothing wrong.
   */
  static async updateCode(id: string, data: { isActive?: boolean; maxUsages?: number }) {
    const code = await prisma.referralCode.findUnique({ where: { id } });
    if (!code) throw new NotFoundError('Referral code not found.');

    const update: Prisma.ReferralCodeUpdateInput = {};
    if (data.isActive !== undefined) update.isActive = data.isActive;
    if (data.maxUsages !== undefined) {
      const n = Number(data.maxUsages);
      if (!Number.isInteger(n) || n < 1) throw new BadRequestError('A code has to allow at least one use.');
      if (n < code.usageCount) {
        throw new BadRequestError(`This code has already been used ${code.usageCount} times. The limit cannot be lower than that.`);
      }
      update.maxUsages = n;
    }

    return prisma.referralCode.update({ where: { id }, data: update });
  }

  /** One referrer in full: their code, who they brought, and what it paid. */
  static async referrer(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, phone: true, email: true, role: true, createdAt: true, referralPoints: true },
    });
    if (!user) throw new NotFoundError('User not found.');

    const codes = await prisma.referralCode.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });
    const invited = await prisma.user.findMany({
      where: { referredBy: { in: codes.map((c) => c.code) } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, name: true, phone: true, createdAt: true, patientProfile: { select: { id: true } } },
    });

    const rewards = await prisma.referralReward.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const earned = await prisma.patientWalletTransaction.aggregate({
      where: { type: 'REFERRAL_REWARD', wallet: { userId } },
      _sum: { amount: true },
    });

    return {
      user,
      codes,
      invited: invited.map((i) => ({ id: i.id, name: i.name, phone: i.phone, joinedAt: i.createdAt })),
      rewards,
      earned: Number(earned._sum?.amount ?? 0),
    };
  }
}
