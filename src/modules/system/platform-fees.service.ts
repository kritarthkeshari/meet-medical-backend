import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';

/**
 * Fees Docnity adds to a booking — a platform fee, a handling fee, the same idea
 * as a delivery fee. Quoted and charged by the server, in whole rupees like every
 * checkout in the app. They are Docnity's: recorded apart from the service price
 * so they never reach a provider's payout.
 */

type Money = number | string | Prisma.Decimal;

export interface FeeRule {
  id: string;
  label: string;
  chargeType: 'FLAT' | 'PERCENT';
  value: Money;
  /** Empty applies to every service. */
  serviceTypes: string[];
  /** The fee is waived on orders of this much or more. */
  freeAbove: Money | null;
  /** A percentage fee never comes to more than this. */
  maxAmount: Money | null;
}

export interface FeeLine {
  feeId: string;
  label: string;
  amount: number;
}

export interface FeeQuote {
  lines: FeeLine[];
  total: number;
}

/** Pure arithmetic, on the price before any coupon. */
export function priceFees(rules: FeeRule[], serviceType: string, listPrice: number): FeeQuote {
  const lines: FeeLine[] = [];
  for (const rule of rules) {
    if (rule.serviceTypes.length > 0 && !rule.serviceTypes.includes(serviceType)) continue;
    if (rule.freeAbove != null && listPrice >= Number(rule.freeAbove)) continue;
    let amount = rule.chargeType === 'PERCENT' ? (listPrice * Number(rule.value)) / 100 : Number(rule.value);
    if (rule.maxAmount != null) amount = Math.min(amount, Number(rule.maxAmount));
    amount = Math.round(amount);
    if (amount > 0) lines.push({ feeId: rule.id, label: rule.label, amount });
  }
  return { lines, total: lines.reduce((sum, line) => sum + line.amount, 0) };
}

export class PlatformFees {
  /** Never throws: a booking must not fail because fees could not be read. */
  static async quote(serviceType: string, listPrice: number, at: Date = new Date()): Promise<FeeQuote> {
    try {
      const rules = await prisma.platformFee.findMany({
        where: {
          isActive: true,
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: at } }] },
            { OR: [{ endsAt: null }, { endsAt: { gt: at } }] },
          ],
        },
        orderBy: { createdAt: 'asc' },
      });
      return priceFees(rules as unknown as FeeRule[], serviceType, listPrice);
    } catch (error) {
      logger.warn(`Could not read platform fees: ${(error as Error).message}`);
      return { lines: [], total: 0 };
    }
  }

  /** Fees charged on a booking. Zero on any booking without them. Never throws. */
  static async chargedOn(bookingId: string): Promise<number> {
    try {
      const rows = await prisma.bookingFee.findMany({ where: { bookingId }, select: { amount: true } });
      return rows.reduce((sum, row) => sum + Number(row.amount), 0);
    } catch (error) {
      logger.warn(`Could not read fees on ${bookingId}: ${(error as Error).message}`);
      return 0;
    }
  }
}
