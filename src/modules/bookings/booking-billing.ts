import prisma from '../../utils/prisma';
import logger from '../../utils/logger';

/**
 * What a booking costs and what is left to pay, worked out once on the server.
 *
 * `amount` on a booking is already the full bill — service price after the
 * coupon, plus Docnity's fees — but screens kept rebuilding it from pieces (a
 * price stashed in the notes, the doctor's listed fee) and left the fees out.
 * The patient then saw one number and the provider collected another. Every
 * screen reads this instead, so both sides see the same figures.
 */

export interface BillingLine {
  label: string;
  amount: number;
}

export interface BookingBilling {
  /** The service itself, before the coupon and without any fee. */
  serviceCharges: number;
  /** Visit, convenience and platform fees, one line each. */
  fees: BillingLine[];
  feesTotal: number;
  /** What the coupon took off. */
  discount: number;
  couponCode: string | null;
  /** The whole bill: service − discount + fees. Equals `amount`. */
  total: number;
  /** Paid from the patient's wallet. */
  walletPaid: number;
  /** Paid any other way already settled (online, or cash already collected). */
  otherPaid: number;
  amountPaid: number;
  /** Still to collect. Zero once settled, cancelled-and-refunded or paid. */
  amountDue: number;
}

interface BillableBooking {
  id: string;
  amount: unknown;
  discountAmount?: unknown;
  couponCode?: string | null;
  walletAmount?: unknown;
  isPaid?: boolean | null;
  paymentStatus?: string | null;
}

interface SplitRow {
  bookingId: string;
  method: string;
  amount: unknown;
  status: string;
}

const money = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

/** Pure arithmetic, so it can be tested without a database. */
export function computeBilling(
  booking: BillableBooking,
  feeLines: BillingLine[],
  splits: SplitRow[],
  instant?: { baseFee: unknown; extraCharges: unknown } | null,
): BookingBilling {
  const total = money(booking.amount);
  const discount = money(booking.discountAmount);

  // An instant visit froze its own quote: base fee plus each extra charge.
  const instantLines: BillingLine[] = [];
  if (instant && Array.isArray(instant.extraCharges)) {
    for (const c of instant.extraCharges as Array<{ label?: unknown; amount?: unknown }>) {
      const amount = money(c?.amount);
      if (amount > 0) instantLines.push({ label: String(c?.label ?? 'Visit charge'), amount });
    }
  }
  const fees = [...instantLines, ...feeLines.filter((l) => money(l.amount) > 0)]
    .map((l) => ({ label: l.label, amount: money(l.amount) }));
  const feesTotal = money(fees.reduce((sum, l) => sum + l.amount, 0));
  const serviceCharges = instant
    ? money(instant.baseFee)
    : Math.max(0, money(total + discount - feesTotal));

  const paid = splits.filter((s) => s.status === 'PAID');
  let walletPaid = money(paid.filter((s) => s.method === 'WALLET').reduce((n, s) => n + money(s.amount), 0));
  let otherPaid = money(paid.filter((s) => s.method !== 'WALLET').reduce((n, s) => n + money(s.amount), 0));
  if (splits.length === 0) {
    // Older bookings carry only the columns.
    walletPaid = Math.min(total, money(booking.walletAmount));
    otherPaid = booking.isPaid || booking.paymentStatus === 'PAID' ? Math.max(0, money(total - walletPaid)) : 0;
  }

  let amountDue: number;
  if (booking.isPaid || booking.paymentStatus === 'PAID' || booking.paymentStatus === 'REFUNDED') {
    amountDue = 0;
  } else if (splits.length > 0) {
    amountDue = money(splits.filter((s) => s.status === 'PENDING').reduce((n, s) => n + money(s.amount), 0));
  } else {
    amountDue = Math.max(0, money(total - walletPaid));
  }
  if (booking.isPaid || booking.paymentStatus === 'PAID') {
    // Settled outside the splits (admin marked it, legacy cash) — count it.
    otherPaid = Math.max(otherPaid, money(total - walletPaid));
  }

  return {
    serviceCharges,
    fees,
    feesTotal,
    discount,
    couponCode: booking.couponCode ?? null,
    total,
    walletPaid,
    otherPaid,
    amountPaid: Math.min(total, money(walletPaid + otherPaid)),
    amountDue,
  };
}

/**
 * Adds `billing` to each booking. Never throws: a booking list must still load
 * if the fee tables cannot be read; it just goes out without the breakdown.
 */
export async function withBilling<T extends BillableBooking>(rows: T[]): Promise<Array<T & { billing: BookingBilling | null }>> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  try {
    const [fees, splits, instants] = await Promise.all([
      prisma.bookingFee.findMany({ where: { bookingId: { in: ids } }, orderBy: { createdAt: 'asc' } }),
      prisma.bookingPaymentSplit.findMany({ where: { bookingId: { in: ids } } }),
      prisma.instantVisit.findMany({ where: { id: { in: ids } }, select: { id: true, baseFee: true, extraCharges: true } }),
    ]);
    const instantById = new Map(instants.map((v) => [v.id, v]));
    return rows.map((row) => ({
      ...row,
      billing: computeBilling(
        row,
        fees.filter((f) => f.bookingId === row.id).map((f) => ({ label: f.label, amount: Number(f.amount) })),
        splits.filter((s) => s.bookingId === row.id),
        instantById.get(row.id) ?? null,
      ),
    }));
  } catch (error) {
    logger.warn(`Could not work out booking billing: ${(error as Error).message}`);
    return rows.map((row) => ({ ...row, billing: null }));
  }
}

export async function billingFor<T extends BillableBooking>(row: T): Promise<T & { billing: BookingBilling | null }> {
  return (await withBilling([row]))[0];
}
