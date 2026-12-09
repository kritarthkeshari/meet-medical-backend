jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: {} }));
import { computeBilling } from '../../src/modules/bookings/booking-billing';

const base = { id: 'b1', amount: 549, discountAmount: 50, couponCode: 'SAVE50', walletAmount: 0, isPaid: false, paymentStatus: 'UNPAID' };

it('splits a scheduled booking into service, fees and discount that add up to the total', () => {
  const bill = computeBilling(base, [{ label: 'Platform fee', amount: 49 }], [
    { bookingId: 'b1', method: 'WALLET', amount: 200, status: 'PAID' },
    { bookingId: 'b1', method: 'COD', amount: 349, status: 'PENDING' },
  ]);
  expect(bill.serviceCharges).toBe(550);
  expect(bill.feesTotal).toBe(49);
  expect(bill.serviceCharges - bill.discount + bill.feesTotal).toBe(bill.total);
  expect(bill.walletPaid).toBe(200);
  expect(bill.amountDue).toBe(349);
});

it('reads an instant visit from its frozen quote', () => {
  const bill = computeBilling({ ...base, amount: 750, discountAmount: 0 }, [], [],
    { baseFee: 600, extraCharges: [{ label: 'Night charge', amount: 150 }] });
  expect(bill.serviceCharges).toBe(600);
  expect(bill.fees).toEqual([{ label: 'Night charge', amount: 150 }]);
  expect(bill.amountDue).toBe(750);
});

it('owes nothing once paid, and falls back to columns on older bookings', () => {
  expect(computeBilling({ ...base, isPaid: true, paymentStatus: 'PAID' }, [], []).amountDue).toBe(0);
  expect(computeBilling({ ...base, walletAmount: 100 }, [], []).amountDue).toBe(449);
});
