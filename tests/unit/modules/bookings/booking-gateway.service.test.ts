import crypto from 'crypto';

const mockBooking = {
  id: 'booking-1', patient: { userId: 'patient-1' }, amount: 100,
  paymentMethod: 'ONLINE', paymentStatus: 'UNPAID', isPaid: false,
  razorpayOrderId: 'order-1', razorpayPaymentId: null,
  paymentSplits: [{ id: 'split-1', method: 'ONLINE', amount: 100, status: 'PENDING' }],
};
const mockPrisma = {
  serviceBooking: { findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
  doctorBooking: { findUnique: jest.fn() },
  nursingRequest: { findUnique: jest.fn() },
  bookingPaymentSplit: { findFirst: jest.fn(), update: jest.fn(), count: jest.fn() },
  $transaction: jest.fn(),
};
const mockRazorpay = {
  payments: { fetch: jest.fn() },
  orders: { create: jest.fn(), fetch: jest.fn(), fetchPayments: jest.fn() },
};
jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/razorpay', () => ({ razorpay: mockRazorpay }));
jest.mock('../../../../src/config', () => ({ __esModule: true, default: {
  RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: 'test-secret',
  RAZORPAY_WEBHOOK_SECRET: 'webhook-secret',
} }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
jest.mock('../../../../src/utils/emitter', () => ({ eventEmitter: { emit: jest.fn() } }));
jest.mock('../../../../src/utils/booking-sync.util', () => ({ syncBookingPayment: jest.fn() }));
jest.mock('../../../../src/modules/admin-notifications/admin-notifications.hooks', () => ({ onPaymentFailed: jest.fn() }));
jest.mock('../../../../src/modules/crm/lead-capture.service', () => ({
  onPaymentAttemptFailed: jest.fn(), onPaymentStarted: jest.fn(),
}));
jest.mock('../../../../src/modules/settings/settings.service', () => ({ SettingsService: {} }));
jest.mock('../../../../src/modules/patientWallet/patient-wallet.service', () => ({ PatientWalletService: {} }));
jest.mock('../../../../src/utils/booking-broadcast.util', () => ({
  broadcastNewBooking: jest.fn(), parseBookingNotesForBroadcast: jest.fn().mockReturnValue({}),
}));

import { PaymentsService } from '../../../../src/modules/payments/payments.service';
import { BookingPaymentService } from '../../../../src/modules/bookings/booking-payment.service';

describe('Razorpay booking settlement', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.serviceBooking.findUnique.mockResolvedValue({ ...mockBooking });
    mockRazorpay.payments.fetch.mockResolvedValue({
      id: 'pay-1', order_id: 'order-1', status: 'captured', currency: 'INR', amount: 10000,
    });
  });

  const signature = crypto.createHmac('sha256', 'test-secret').update('order-1|pay-1').digest('hex');

  it('rejects payment attempts for another patient before gateway access', async () => {
    await expect(PaymentsService.createOrder('booking-1', 'SERVICE', 'other-user'))
      .rejects.toThrow(/another account/);
    expect(mockRazorpay.orders.create).not.toHaveBeenCalled();
  });

  it('reuses a pending order after a lost create-order response', async () => {
    mockRazorpay.orders.fetch.mockResolvedValue({ id: 'order-1', amount: 10000, currency: 'INR' });
    const order = await PaymentsService.createOrder('booking-1', 'SERVICE', 'patient-1');
    expect(order.id).toBe('order-1');
    expect(order.keyId).toBe('rzp_test_key');
    expect(mockRazorpay.orders.create).not.toHaveBeenCalled();
  });

  it('rejects a mismatched order and forged signature', async () => {
    await expect(PaymentsService.verifyPayment('booking-1', 'SERVICE', 'other-order', 'pay-1', signature, 'patient-1'))
      .rejects.toThrow(/does not belong/);
    await expect(PaymentsService.verifyPayment('booking-1', 'SERVICE', 'order-1', 'pay-1', 'bad', 'patient-1'))
      .rejects.toThrow(/Invalid payment signature/);
    expect(mockRazorpay.payments.fetch).not.toHaveBeenCalled();
  });

  it('does not settle when captured amount differs from the online split', async () => {
    mockRazorpay.payments.fetch.mockResolvedValue({
      id: 'pay-1', order_id: 'order-1', status: 'captured', currency: 'INR', amount: 9900,
    });
    await expect(PaymentsService.verifyPayment('booking-1', 'SERVICE', 'order-1', 'pay-1', signature, 'patient-1'))
      .rejects.toThrow(/expected order and amount/);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns the already settled booking on duplicate callbacks', async () => {
    mockPrisma.serviceBooking.findUnique.mockResolvedValue({ ...mockBooking,
      isPaid: true, paymentStatus: 'PAID', razorpayPaymentId: 'pay-1' });
    const paid = await PaymentsService.verifyPayment('booking-1', 'SERVICE',
      'order-1', 'pay-1', signature, 'patient-1');
    expect(paid.isPaid).toBe(true);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('settles the online split and booking together after capture', async () => {
    const tx = {
      serviceBooking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue({ ...mockBooking, isPaid: true,
          paymentStatus: 'PAID', razorpayPaymentId: 'pay-1' }),
      },
      bookingPaymentSplit: {
        findFirst: jest.fn().mockResolvedValue(mockBooking.paymentSplits[0]),
        update: jest.fn().mockResolvedValue({}),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    mockPrisma.$transaction.mockImplementation((fn: (client: typeof tx) => unknown) => fn(tx));
    const paid = await PaymentsService.verifyPayment('booking-1', 'SERVICE',
      'order-1', 'pay-1', signature, 'patient-1');
    expect(paid.isPaid).toBe(true);
    expect(tx.bookingPaymentSplit.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'PAID', reference: 'pay-1' }),
    }));
    expect(tx.serviceBooking.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ isPaid: true, paymentStatus: 'PAID' }),
    }));
  });
});

describe('wallet and gateway split validation', () => {
  it('keeps wallet credit separate from the online amount due', () => {
    expect(BookingPaymentService.normaliseSplits({ amount: 100,
      walletAmount: 30, paymentMethod: 'ONLINE' })).toEqual([
        { method: 'WALLET', amount: 30 }, { method: 'ONLINE', amount: 70 },
      ]);
  });

  it('rejects multiple remainder methods and sub-rupee online payments', async () => {
    await expect(BookingPaymentService.validate({ userId: 'patient-1', total: 100,
      splits: [{ method: 'COD' as any, amount: 50 },
        { method: 'ONLINE' as any, amount: 50 }] }))
      .rejects.toThrow(/one method/);
    await expect(BookingPaymentService.validate({ userId: 'patient-1', total: 0.5,
      splits: [{ method: 'ONLINE' as any, amount: 0.5 }] }))
      .rejects.toThrow(/at least/);
  });
});
