import { notifyExclusiveCouponAssigned } from './exclusive-coupon-notifications';
import prisma from '../../utils/prisma';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { Prisma, CouponDiscountType } from '@prisma/client';
import { couponInputSchema } from './coupons.schema';

/** Round currency to 2 decimals to avoid floating-point dust. */
function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export interface CouponInput {
  assignedUserId?: string | null;
  code?: string;
  title?: string | null;
  description?: string | null;
  imageUrl?: string | null;
  discountType?: CouponDiscountType;
  discountValue?: number;
  maxDiscount?: number | null;
  minOrderValue?: number;
  features?: string[];
  serviceTypes?: string[];
  badgeColor?: string | null;
  validFrom?: string | null;
  validUntil?: string | null;
  usageLimit?: number | null;
  perUserLimit?: number | null;
  isActive?: boolean;
}

export interface ValidationResult {
  valid: boolean;
  message: string;
  discount: number;
  finalAmount: number;
  coupon?: unknown;
}

export class CouponsService {
  // ── Admin CRUD ────────────────────────────────────────────────────────────

  static async list() {
    return prisma.coupon.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { redemptions: true } }, assignedUser: { select: { id: true, name: true, phone: true, email: true } } },
    });
  }

  /** Checkout lists usable coupons; the private profile list also shows assigned upcoming offers. */
  static async listActive(params: { serviceType?: string; orderValue?: number; userId?: string; exclusiveOnly?: boolean }) {
    if (params.exclusiveOnly && !params.userId) return [];
    const now = new Date();
    const coupons = await prisma.coupon.findMany({
      where: {
        isActive: true,
        AND: [
          params.exclusiveOnly
            ? { assignedUserId: params.userId! }
            : { OR: [{ assignedUserId: null }, ...(params.userId ? [{ assignedUserId: params.userId }] : [])] },
          ...(params.exclusiveOnly ? [] : [{ OR: [{ validFrom: null }, { validFrom: { lte: now } }] }]),
          { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
        ],
      },
      orderBy: { createdAt: 'desc' },
      include: { redemptions: { where: { userId: params.userId ?? '' }, select: { id: true } } },
    });

    // Filter by service applicability in memory (small list; keeps the query simple).
    return coupons.filter((c) => {
      if (params.serviceType && c.serviceTypes.length > 0) {
        if (!c.serviceTypes.includes(params.serviceType)) return false;
      }
      // Coupons whose global usage is exhausted are hidden.
      if (c.usageLimit != null && c.usedCount >= c.usageLimit) return false;
      if (c.perUserLimit != null && c.redemptions.length >= c.perUserLimit) return false;
      return true;
    }).map(({ redemptions, ...coupon }) => ({ ...coupon,
      remainingUses: coupon.perUserLimit == null ? null : coupon.perUserLimit - redemptions.length,
    }));
  }

  private static normalize(input: CouponInput): Prisma.CouponUncheckedCreateInput {
    const parsed = couponInputSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0].message);
    input = parsed.data;
    const code = (input.code ?? '').trim().toUpperCase();
    const discountType = input.discountType ?? 'PERCENTAGE';
    const discountValue = Number(input.discountValue);

    if (!code) throw new BadRequestError('Coupon code is required');
    if (!Number.isFinite(discountValue) || discountValue <= 0) {
      throw new BadRequestError('Discount value must be a positive number');
    }
    if (discountType === 'PERCENTAGE' && discountValue > 100) {
      throw new BadRequestError('Percentage discount cannot exceed 100');
    }

    return {
      assignedUserId: input.assignedUserId ?? null,
      code,
      title: input.title?.trim() || null,
      description: input.description?.trim() || null,
      imageUrl: input.imageUrl?.trim() || null,
      discountType,
      discountValue,
      maxDiscount:
        input.maxDiscount != null && `${input.maxDiscount}` !== ''
          ? Number(input.maxDiscount)
          : null,
      minOrderValue: input.minOrderValue != null ? Number(input.minOrderValue) : 0,
      features: (input.features ?? []).map((f) => `${f}`.trim()).filter(Boolean),
      serviceTypes: (input.serviceTypes ?? []).map((s) => `${s}`.trim()).filter(Boolean),
      badgeColor: input.badgeColor?.trim() || null,
      validFrom: input.validFrom ? new Date(input.validFrom) : null,
      validUntil: input.validUntil ? new Date(input.validUntil) : null,
      usageLimit:
        input.usageLimit != null && `${input.usageLimit}` !== ''
          ? Number(input.usageLimit)
          : null,
      perUserLimit:
        input.perUserLimit != null && `${input.perUserLimit}` !== ''
          ? Number(input.perUserLimit)
          : null,
      isActive: input.isActive ?? true,
    };
  }

  static async create(input: CouponInput) {
    const data = CouponsService.normalize(input);
    await CouponsService.checkAssignedUser(data.assignedUserId);
    try {
      const coupon = await prisma.coupon.create({ data });
      await notifyExclusiveCouponAssigned(coupon);
      return coupon;
    } catch (e: any) {
      if (e.code === 'P2002') throw new BadRequestError('A coupon with this code already exists');
      throw e;
    }
  }

  static async update(id: string, input: CouponInput) {
    const existing = await prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Coupon not found');

    // Merge the patch over the existing row, converting stored Dates back to ISO
    // strings so the shape matches CouponInput before normalization.
    const merged: CouponInput = {
      assignedUserId: input.assignedUserId !== undefined ? input.assignedUserId : existing.assignedUserId,
      code: input.code ?? existing.code,
      title: input.title !== undefined ? input.title : existing.title,
      description: input.description !== undefined ? input.description : existing.description,
      imageUrl: input.imageUrl !== undefined ? input.imageUrl : existing.imageUrl,
      discountType: input.discountType ?? existing.discountType,
      discountValue: input.discountValue ?? existing.discountValue,
      maxDiscount: input.maxDiscount !== undefined ? input.maxDiscount : existing.maxDiscount,
      minOrderValue: input.minOrderValue ?? existing.minOrderValue,
      features: input.features ?? existing.features,
      serviceTypes: input.serviceTypes ?? existing.serviceTypes,
      badgeColor: input.badgeColor !== undefined ? input.badgeColor : existing.badgeColor,
      validFrom: input.validFrom !== undefined ? input.validFrom : existing.validFrom?.toISOString() ?? null,
      validUntil: input.validUntil !== undefined ? input.validUntil : existing.validUntil?.toISOString() ?? null,
      usageLimit: input.usageLimit !== undefined ? input.usageLimit : existing.usageLimit,
      perUserLimit: input.perUserLimit !== undefined ? input.perUserLimit : existing.perUserLimit,
      isActive: input.isActive ?? existing.isActive,
    };

    const data = CouponsService.normalize(merged);
    await CouponsService.checkAssignedUser(data.assignedUserId);
    try {
      const coupon = await prisma.coupon.update({ where: { id }, data });
      await notifyExclusiveCouponAssigned(coupon, existing);
      return coupon;
    } catch (e: any) {
      if (e.code === 'P2002') throw new BadRequestError('A coupon with this code already exists');
      throw e;
    }
  }

  static async remove(id: string) {
    const existing = await prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Coupon not found');
    await prisma.coupon.delete({ where: { id } });
  }

  private static async checkAssignedUser(userId?: string | null) {
    if (!userId) return;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, status: true } });
    if (!user || user.role !== 'PATIENT' || user.status !== 'ACTIVE') {
      throw new BadRequestError('Select an active patient account for this exclusive coupon');
    }
  }

  // ── Validation & redemption ───────────────────────────────────────────────

  /** Compute the discount a coupon grants on a given order value. */
  private static computeDiscount(
    coupon: { discountType: CouponDiscountType; discountValue: number; maxDiscount: number | null },
    orderValue: number
  ): number {
    let discount: number;
    if (coupon.discountType === 'PERCENTAGE') {
      discount = orderValue * (coupon.discountValue / 100);
      if (coupon.maxDiscount != null) discount = Math.min(discount, coupon.maxDiscount);
    } else {
      discount = coupon.discountValue;
    }
    // Never discount below zero.
    discount = Math.min(discount, orderValue);
    return round2(Math.max(0, discount));
  }

  /**
   * Full server-side verification. Never trust a client-computed discount — the
   * app must call this and use the returned `discount`/`finalAmount`.
   */
  static async validate(params: {
    code: string;
    orderValue: number;
    serviceType?: string;
    userId?: string;
  }, db: Prisma.TransactionClient = prisma): Promise<ValidationResult> {
    const code = (params.code ?? '').trim().toUpperCase();
    const orderValue = Number(params.orderValue);

    const fail = (message: string): ValidationResult => ({
      valid: false,
      message,
      discount: 0,
      finalAmount: round2(Number.isFinite(orderValue) ? orderValue : 0),
    });

    if (!code) return fail('Enter a coupon code');
    if (!Number.isFinite(orderValue) || orderValue <= 0) return fail('Invalid order value');

    const coupon = await db.coupon.findUnique({ where: { code } });
    if (!coupon) return fail('Invalid coupon code');
    if (coupon.assignedUserId && coupon.assignedUserId !== params.userId) {
      return fail('This coupon is not available for your account');
    }
    if (!coupon.isActive) return fail('This coupon is no longer active');

    const now = new Date();
    if (coupon.validFrom && now < coupon.validFrom) return fail('This coupon is not active yet');
    if (coupon.validUntil && now > coupon.validUntil) return fail('This coupon has expired');

    if (orderValue < coupon.minOrderValue) {
      return fail(`Add items worth ₹${round2(coupon.minOrderValue)} or more to use this coupon`);
    }

    if (coupon.serviceTypes.length > 0 && params.serviceType) {
      if (!coupon.serviceTypes.includes(params.serviceType)) {
        return fail('This coupon does not apply to this service');
      }
    }

    if (coupon.usageLimit != null && coupon.usedCount >= coupon.usageLimit) {
      return fail('This coupon has reached its usage limit');
    }

    if (coupon.perUserLimit != null && params.userId) {
      const used = await db.couponRedemption.count({
        where: { couponId: coupon.id, userId: params.userId },
      });
      if (used >= coupon.perUserLimit) {
        return fail('You have already used this coupon the maximum number of times');
      }
    }

    const discount = CouponsService.computeDiscount(coupon, orderValue);
    if (discount <= 0) return fail('This coupon gives no discount on this order');

    return {
      valid: true,
      message: 'Coupon applied',
      discount,
      finalAmount: round2(orderValue - discount),
      coupon,
    };
  }

  /**
   * Record a redemption and bump the usage counter atomically. Call this only
   * after the order/booking is actually placed (re-validates to be safe).
   */
  static async redeem(params: {
    code: string;
    orderValue: number;
    serviceType?: string;
    userId: string;
    bookingId?: string;
  }): Promise<ValidationResult> {
    return prisma.$transaction(async tx => {
      // Serialize redemption with booking checkout and admin edits of this coupon.
      const code = (params.code ?? '').trim().toUpperCase();
      await tx.$queryRaw`SELECT "id" FROM "coupons" WHERE "code" = ${code} FOR UPDATE`;
      const result = await CouponsService.validate(params, tx);
      if (!result.valid) return result;

      const coupon = result.coupon as { id: string; code: string };
      await tx.couponRedemption.create({
        data: {
          couponId: coupon.id,
          userId: params.userId,
          bookingId: params.bookingId ?? null,
          code: coupon.code,
          discount: result.discount,
          orderValue: round2(Number(params.orderValue)),
        },
      });
      await tx.coupon.update({
        where: { id: coupon.id },
        data: { usedCount: { increment: 1 } },
      });

      return result;
    });
  }
}
