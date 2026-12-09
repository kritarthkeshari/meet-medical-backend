/**
 * Decides whether a Razorpay payment needs an operator, and why.
 *
 * Pure on purpose: every money rule hangs off this, so it has to be testable
 * without a database or a gateway.
 */

export const PAYMENT_FLAGS = [
  'CAPTURED_NO_BOOKING',
  'ORDER_MISMATCH',
  'CAPTURED_NOT_SETTLED',
  'AMOUNT_MISMATCH',
  'DUPLICATE_PAYMENT',
  'BOOKING_CANCELLED_NO_REFUND',
  'BOOKING_STUCK',
  'TOPUP_NOT_CREDITED',
  'COLLECTION_NOT_SETTLED',
  'REFUND_STUCK',
  'AUTHORIZED_NOT_CAPTURED',
] as const;
export type PaymentFlag = (typeof PAYMENT_FLAGS)[number];

export type PaymentPurpose = 'BOOKING' | 'WALLET_TOPUP' | 'PROVIDER_COLLECTION' | 'UNKNOWN';

const CLOSED_BOOKING = ['CANCELLED', 'REJECTED', 'EXPIRED'];

/** Verification normally finishes in seconds. This avoids flagging a checkout in flight. */
const SETTLEMENT_GRACE_MS = 10 * 60_000;
const AUTHORIZED_GRACE_MS = 30 * 60_000;
const REFUND_QUEUE_GRACE_MS = 60 * 60_000;
/** Razorpay quotes 5-7 working days for a normal refund. */
const REFUND_SUBMITTED_GRACE_MS = 14 * 24 * 60 * 60_000;

export interface PaymentLink {
  purpose: PaymentPurpose;
  /** False when only notes point at the booking, and its own order id differs. */
  orderMatches?: boolean;
  booking?: {
    status: string;
    razorpayPaymentId: string | null;
    scheduledAt: Date | null;
    /** What this booking expected to collect online, in paise. */
    dueOnlinePaise: number | null;
  };
  topupStatus?: string;
  collectionStatus?: string;
}

export interface OpenRefund {
  /** Local ledger row, or a cancellation intent in booking_refunds. */
  kind: 'LEDGER' | 'CANCELLATION';
  status: string;
  createdAt: Date;
  amountPaise: number;
}

export interface ClassifyInput {
  now: Date;
  id: string;
  status: string;
  amountPaise: number;
  amountRefundedPaise: number;
  gatewayCreatedAt: Date;
  link: PaymentLink;
  openRefunds: OpenRefund[];
  stuckBookingHours: number;
}

export interface Classification {
  flag: PaymentFlag | null;
  detail: string | null;
}

const ok: Classification = { flag: null, detail: null };
const flagged = (flag: PaymentFlag, detail: string): Classification => ({ flag, detail });

function stuckRefund(input: ClassifyInput): OpenRefund | undefined {
  const age = (row: OpenRefund) => input.now.getTime() - row.createdAt.getTime();
  return input.openRefunds.find((row) => {
    if (row.status === 'REVIEW') return true;
    if (row.status === 'SUBMITTED') return age(row) > REFUND_SUBMITTED_GRACE_MS;
    return age(row) > REFUND_QUEUE_GRACE_MS;
  });
}

export function classifyPayment(input: ClassifyInput): Classification {
  const stuck = stuckRefund(input);
  if (stuck) {
    const source = stuck.kind === 'CANCELLATION' ? 'Cancellation refund' : 'Refund';
    return flagged('REFUND_STUCK', stuck.status === 'REVIEW'
      ? `${source} needs review before it can complete.`
      : `${source} has been ${stuck.status.toLowerCase()} for longer than expected.`);
  }

  const age = input.now.getTime() - input.gatewayCreatedAt.getTime();

  if (input.status === 'authorized') {
    return age > AUTHORIZED_GRACE_MS
      ? flagged('AUTHORIZED_NOT_CAPTURED', 'Money is held on the patient\'s account but was never captured.')
      : ok;
  }
  if (input.status !== 'captured') return ok;
  if (input.amountPaise - input.amountRefundedPaise <= 0) return ok;

  const settlementDue = age > SETTLEMENT_GRACE_MS;
  const { link } = input;

  if (link.purpose === 'WALLET_TOPUP') {
    return link.topupStatus !== 'COMPLETED' && settlementDue
      ? flagged('TOPUP_NOT_CREDITED', 'Captured, but the wallet top-up was not credited.')
      : ok;
  }
  if (link.purpose === 'PROVIDER_COLLECTION') {
    return link.collectionStatus !== 'PAID' && settlementDue
      ? flagged('COLLECTION_NOT_SETTLED', 'Captured, but the provider collection is still open.')
      : ok;
  }
  if (link.purpose === 'UNKNOWN' || !link.booking) {
    return settlementDue
      ? flagged('CAPTURED_NO_BOOKING', 'Captured at Razorpay, but no booking, top-up or collection matches it.')
      : ok;
  }

  const { booking } = link;

  if (link.orderMatches === false) {
    return flagged('ORDER_MISMATCH', 'Paid on an order the booking does not hold, so it cannot settle by itself.');
  }
  if (booking.razorpayPaymentId && booking.razorpayPaymentId !== input.id) {
    return flagged('DUPLICATE_PAYMENT', `Booking was already paid by ${booking.razorpayPaymentId}. This is a second capture.`);
  }
  if (CLOSED_BOOKING.includes(booking.status)) {
    return input.openRefunds.length === 0
      ? flagged('BOOKING_CANCELLED_NO_REFUND', 'Booking is closed, but the captured money has not been returned.')
      : ok;
  }
  if (!booking.razorpayPaymentId) {
    if (!settlementDue) return ok;
    if (booking.dueOnlinePaise !== null && booking.dueOnlinePaise !== input.amountPaise) {
      return flagged('AMOUNT_MISMATCH', `Captured amount differs from the ${booking.dueOnlinePaise} paise this booking expected online.`);
    }
    return flagged('CAPTURED_NOT_SETTLED', 'Captured, but the booking was never marked as paid.');
  }
  if (booking.status === 'PENDING') {
    // A visit booked for next week is not stuck just because nobody has taken it yet.
    const startsAt = Math.max(booking.scheduledAt?.getTime() ?? 0, input.gatewayCreatedAt.getTime());
    if (input.now.getTime() - startsAt > input.stuckBookingHours * 3_600_000) {
      return flagged('BOOKING_STUCK', `Paid, but no provider has accepted the booking ${input.stuckBookingHours}h after it was due.`);
    }
  }
  return ok;
}

/**
 * The extra confirmation a refund needs, or null when none. Returning money while
 * the service or the wallet credit still stands can lose it twice over, so an
 * admin has to say they know, and a rule can never say so.
 */
export function refundRisk(payment: {
  purpose: string;
  linkSettled: boolean;
  bookingStatus: string | null;
}): string | null {
  if (!payment.linkSettled) return null;
  if (payment.purpose === 'BOOKING' && !CLOSED_BOOKING.includes(payment.bookingStatus ?? '')) {
    return `This booking is still ${payment.bookingStatus ?? 'open'}. A refund does not cancel it, so the visit can still go ahead unpaid.`;
  }
  if (payment.purpose === 'WALLET_TOPUP') {
    return 'This top-up was already credited to the patient\'s wallet. Debit the wallet first, or the patient keeps both.';
  }
  if (payment.purpose === 'PROVIDER_COLLECTION') {
    return 'This collection is already settled with the provider. Refunding does not reverse what they were credited.';
  }
  return null;
}
