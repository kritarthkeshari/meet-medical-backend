jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: {
  serviceBooking: { findUnique: jest.fn() },
  $transaction: jest.fn(),
} }));
jest.mock('../../../src/utils/razorpay', () => ({ razorpay: {
  orders: { fetch: jest.fn(), fetchPayments: jest.fn() },
  payments: { fetch: jest.fn(), refund: jest.fn() },
} }));
jest.mock('../../../src/config', () => ({ __esModule: true, default: {
  RAZORPAY_KEY_ID: 'test_key', RAZORPAY_KEY_SECRET: 'test_secret',
} }));
jest.mock('../../../src/modules/bookings/booking-payment.service', () => ({
  BookingPaymentService: { refundOnCancellation: jest.fn().mockResolvedValue({ walletRefunded: 0, failed: [] }) },
}));
jest.mock('../../../src/utils/booking-sync.util', () => ({
  syncBookingStatus: jest.fn(), syncBookingPayment: jest.fn(),
}));
jest.mock('../../../src/modules/crm/lead-capture.service', () => ({
  onPaymentAttemptFailed: jest.fn(), onPaymentStarted: jest.fn(),
}));
jest.mock('../../../src/modules/admin-notifications/admin-notifications.hooks', () => ({ onPaymentFailed: jest.fn() }));
jest.mock('../../../src/utils/booking-broadcast.util', () => ({ broadcastNewBooking: jest.fn(), parseBookingNotesForBroadcast: jest.fn() }));

import prisma from '../../../src/utils/prisma';
import { razorpay } from '../../../src/utils/razorpay';
import { PaymentsService } from '../../../src/modules/payments/payments.service';
import { BookingPaymentService } from '../../../src/modules/bookings/booking-payment.service';

const booking = { id: 'booking-1', patient: { userId: 'owner' },
  status: 'PENDING', isPaid: false, paymentMethod: 'ONLINE',
  razorpayOrderId: null, razorpayPaymentId: null, paymentSplits: [{ method: 'ONLINE', status: 'PENDING', amount: 100 }] };

describe('failed online service booking retry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.serviceBooking.findUnique as jest.Mock).mockResolvedValue({ ...booking });
    (BookingPaymentService.refundOnCancellation as jest.Mock).mockResolvedValue({ walletRefunded: 0, failed: [] });
  });

  it('atomically cancels an unpaid booking and fails its online split, never changing it to COD', async () => {
    const tx = {
      serviceBooking: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      bookingPaymentSplit: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      attendanceSession: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      doctorBooking: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    (prisma.$transaction as jest.Mock).mockImplementation((callback) => callback(tx));
    const result = await PaymentsService.cancelUnpaidService('booking-1', 'owner');
    expect(result).toMatchObject({ cancelled: true, paid: false });
    expect(tx.serviceBooking.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: 'CANCELLED' },
      where: expect.objectContaining({ paymentMethod: 'ONLINE', isPaid: false }),
    }));
    expect(tx.bookingPaymentSplit.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: 'FAILED' },
    }));
  });

  it('refuses cancellation while Razorpay still has an authorized payment', async () => {
    (prisma.serviceBooking.findUnique as jest.Mock).mockResolvedValue({ ...booking, razorpayOrderId: 'order-1' });
    (razorpay.orders.fetch as jest.Mock).mockResolvedValue({ status: 'attempted' });
    (razorpay.orders.fetchPayments as jest.Mock).mockResolvedValue({ items: [{ status: 'authorized' }] });
    await expect(PaymentsService.cancelUnpaidService('booking-1', 'owner')).rejects.toThrow('still being processed');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('does not cancel another patient’s booking', async () => {
    await expect(PaymentsService.cancelUnpaidService('booking-1', 'stranger')).rejects.toThrow();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('keeps the booking pending when the gateway cannot be checked', async () => {
    (prisma.serviceBooking.findUnique as jest.Mock).mockResolvedValue({ ...booking, razorpayOrderId: 'order-1' });
    (razorpay.orders.fetch as jest.Mock).mockRejectedValue(new Error('Gateway unavailable'));
    (razorpay.orders.fetchPayments as jest.Mock).mockResolvedValue({ items: [] });
    await expect(PaymentsService.cancelUnpaidService('booking-1', 'owner')).rejects.toThrow('Gateway unavailable');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refunds a captured payment arriving after cancellation without reviving the booking', async () => {
    (prisma.serviceBooking.findUnique as jest.Mock).mockResolvedValue({ ...booking,
      status: 'CANCELLED', razorpayOrderId: 'order-1' });
    (razorpay.orders.fetchPayments as jest.Mock).mockResolvedValue({ items: [{
      id: 'pay-1', order_id: 'order-1', status: 'captured', amount: 10000, currency: 'INR',
    }] });
    (razorpay.payments.fetch as jest.Mock).mockResolvedValue({ amount: 10000, amount_refunded: 0 });
    (razorpay.payments.refund as jest.Mock).mockResolvedValue({ id: 'refund-1' });
    await expect(PaymentsService.reconcile('booking-1', 'SERVICE', 'owner')).rejects.toThrow('refunded');
    expect(razorpay.payments.refund).toHaveBeenCalledWith('pay-1', expect.objectContaining({ amount: 10000 }));
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
