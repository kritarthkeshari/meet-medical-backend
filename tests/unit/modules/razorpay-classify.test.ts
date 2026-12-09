import { classifyPayment, ClassifyInput, refundRisk } from '../../../src/modules/payments/razorpay-classify';

const now = new Date('2026-11-09T12:00:00Z');
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
const booking = (over = {}) => ({ status: 'ACCEPTED', razorpayPaymentId: 'pay_1', scheduledAt: hoursAgo(1), dueOnlinePaise: 10000, ...over });
const input = (over: Partial<ClassifyInput> = {}): ClassifyInput => ({
  now, id: 'pay_1', status: 'captured', amountPaise: 10000, amountRefundedPaise: 0, gatewayCreatedAt: hoursAgo(2),
  link: { purpose: 'BOOKING', orderMatches: true, booking: booking() }, openRefunds: [], stuckBookingHours: 6, ...over,
});
const flag = (over: Partial<ClassifyInput>) => classifyPayment(input(over)).flag;

describe('classifyPayment', () => {
  it('leaves a settled, moving booking alone', () => expect(flag({})).toBeNull());

  it('flags a capture nothing claims, but not during the settlement grace period', () => {
    const link = { purpose: 'UNKNOWN' as const };
    expect(flag({ link })).toBe('CAPTURED_NO_BOOKING');
    expect(flag({ link, gatewayCreatedAt: new Date(now.getTime() - 60_000) })).toBeNull();
  });

  it('flags a booking that was never marked paid, or expected a different amount', () => {
    const unsettled = { purpose: 'BOOKING' as const, orderMatches: true, booking: booking({ razorpayPaymentId: null }) };
    expect(flag({ link: unsettled })).toBe('CAPTURED_NOT_SETTLED');
    expect(flag({ link: { ...unsettled, booking: booking({ razorpayPaymentId: null, dueOnlinePaise: 5000 }) } })).toBe('AMOUNT_MISMATCH');
  });

  it('flags a second capture on a booking another payment already paid', () => {
    expect(flag({ link: { purpose: 'BOOKING', orderMatches: true, booking: booking({ razorpayPaymentId: 'pay_other' }) } })).toBe('DUPLICATE_PAYMENT');
  });

  it('flags a payment on an order the booking does not hold', () => {
    expect(flag({ link: { purpose: 'BOOKING', orderMatches: false, booking: booking({ razorpayPaymentId: null }) } })).toBe('ORDER_MISMATCH');
  });

  it('flags a closed booking with money unreturned, unless a refund is already on its way', () => {
    const link = { purpose: 'BOOKING' as const, orderMatches: true, booking: booking({ status: 'CANCELLED' }) };
    expect(flag({ link })).toBe('BOOKING_CANCELLED_NO_REFUND');
    expect(flag({ link, openRefunds: [{ kind: 'CANCELLATION', status: 'QUEUED', createdAt: hoursAgo(0.1), amountPaise: 10000 }] })).toBeNull();
  });

  it('calls a paid, unaccepted booking stuck only once it is overdue, not when it is days away', () => {
    const pending = (scheduledAt: Date) => ({ purpose: 'BOOKING' as const, orderMatches: true, booking: booking({ status: 'PENDING', scheduledAt }) });
    expect(flag({ link: pending(hoursAgo(7)), gatewayCreatedAt: hoursAgo(8) })).toBe('BOOKING_STUCK');
    expect(flag({ link: pending(hoursAgo(5)), gatewayCreatedAt: hoursAgo(8) })).toBeNull();
    expect(flag({ link: pending(new Date(now.getTime() + 72 * 3_600_000)), gatewayCreatedAt: hoursAgo(8) })).toBeNull();
  });

  it('flags refunds that stopped moving, whichever flow owns them', () => {
    const stuck = (status: string, age: number, kind: 'LEDGER' | 'CANCELLATION' = 'LEDGER') => flag({ openRefunds: [{ kind, status, createdAt: hoursAgo(age), amountPaise: 100 }] });
    expect(stuck('REVIEW', 0)).toBe('REFUND_STUCK');
    expect(stuck('QUEUED', 2, 'CANCELLATION')).toBe('REFUND_STUCK');
    expect(stuck('QUEUED', 0.5)).toBeNull();
    expect(stuck('SUBMITTED', 24 * 5)).toBeNull();
    expect(stuck('SUBMITTED', 24 * 20)).toBe('REFUND_STUCK');
  });

  it('flags a top-up or collection that captured without being applied', () => {
    expect(flag({ link: { purpose: 'WALLET_TOPUP', topupStatus: 'PENDING' } })).toBe('TOPUP_NOT_CREDITED');
    expect(flag({ link: { purpose: 'WALLET_TOPUP', topupStatus: 'COMPLETED' } })).toBeNull();
    expect(flag({ link: { purpose: 'PROVIDER_COLLECTION', collectionStatus: 'PENDING' } })).toBe('COLLECTION_NOT_SETTLED');
  });

  it('flags money held but not captured after a while', () => {
    expect(flag({ status: 'authorized', link: { purpose: 'UNKNOWN' } })).toBe('AUTHORIZED_NOT_CAPTURED');
    expect(flag({ status: 'authorized', link: { purpose: 'UNKNOWN' }, gatewayCreatedAt: hoursAgo(0.1) })).toBeNull();
  });

  it('has nothing to say about failed or fully refunded payments', () => {
    expect(flag({ status: 'failed', link: { purpose: 'UNKNOWN' } })).toBeNull();
    expect(flag({ status: 'refunded', amountRefundedPaise: 10000, link: { purpose: 'UNKNOWN' } })).toBeNull();
    expect(flag({ amountRefundedPaise: 10000, link: { purpose: 'UNKNOWN' } })).toBeNull();
  });
});

describe('refundRisk', () => {
  it('warns on an open settled booking, not a cancelled one or a duplicate capture', () => {
    expect(refundRisk({ purpose: 'BOOKING', linkSettled: true, bookingStatus: 'ACCEPTED' })).toContain('does not cancel');
    expect(refundRisk({ purpose: 'BOOKING', linkSettled: true, bookingStatus: 'CANCELLED' })).toBeNull();
    expect(refundRisk({ purpose: 'BOOKING', linkSettled: false, bookingStatus: 'ACCEPTED' })).toBeNull();
  });

  it('warns when a wallet was already credited, or a collection settled', () => {
    expect(refundRisk({ purpose: 'WALLET_TOPUP', linkSettled: true, bookingStatus: null })).toContain('wallet');
    expect(refundRisk({ purpose: 'PROVIDER_COLLECTION', linkSettled: true, bookingStatus: null })).toContain('provider');
    expect(refundRisk({ purpose: 'UNKNOWN', linkSettled: false, bookingStatus: null })).toBeNull();
  });
});
