/**
 * CARETAKER variant of shift-package-booking-flow: the same package model
 * booked as a caretaker service.
 *
 * End to end through the service layer, on an in-memory database: an admin
 * saves a care package with two shifts, a package discount, a nurse discount
 * and long-stay tiers; the patient listing prices it; the patient quotes the
 * night shift with two nurses over a 30-day schedule; the booking is created
 * at exactly that price; the online payment is ordered, signed, verified and
 * settles the booking as PAID.
 */
import crypto from 'crypto';

type Row = Record<string, any>;
const db: { bookings: Row[]; splits: Row[]; sessions: Row[] } = { bookings: [], splits: [], sessions: [] };

const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
const PLAN_ID = '33333333-3333-4333-8333-333333333333';
const FIXED_ID = '44444444-4444-4444-8444-444444444444';

// Filled from what the admin form saves (see the first test).
const plan: Row = { id: PLAN_ID, nursingServiceId: SERVICE_ID, name: '7 Days', durationDays: 7, sessionCount: null, isActive: true, strikePrice: null };
// A fixed-price 10-day package (₹15,000) with its own 10% discount and a
// "book it 2× longer" tier, as the admin editor saves it (20+ days, 5% off).
const fixedPlan: Row = {
  id: FIXED_ID, nursingServiceId: SERVICE_ID, name: '10 Days', durationDays: 10, price: 15000, strikePrice: null,
  sessionCount: null, isActive: true, pricingModel: null, discountType: 'PERCENTAGE', discountValue: 10,
  longStayDiscounts: [{ minDays: 1, type: 'PERCENTAGE', value: 5, label: 'Long-stay discount: 5% off' }],
};
const service: Row = {
  id: SERVICE_ID, type: 'CARETAKER', isActive: true, basePrice: null, perDayPrice: 1200,
  strikeBasePrice: null, strikePerDayPrice: null, workingDays: [], timeSlots: [{ start: '00:00', end: '23:59' }],
  slotMinutes: 60, minNoticeMinutes: 0, carePlans: [plan, fixedPlan],
};

function matches(row: Row, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === 'OR') return (cond as any[]).some((c) => matches(row, c));
    if (key === 'AND') return (cond as any[]).every((c) => matches(row, c));
    const v = row[key];
    if (cond === null) return v == null;
    if (typeof cond !== 'object') return v === cond;
    if (!(key in row) && !('in' in cond) && !('not' in cond)) return true;
    if ('in' in cond) return cond.in.includes(v);
    if ('not' in cond) return cond.not === null ? v != null : v !== cond.not;
    return true;
  });
}
const withRelations = (b: Row | null) => (b
  ? { ...b, patient: { id: b.patientId, userId: 'patient-user', user: { name: 'Pat', phone: '9000000000' } },
    paymentSplits: db.splits.filter((s) => s.bookingId === b.id) }
  : null);
const findBooking = (where: any) => db.bookings.find((b) => b.id === where.id) ?? null;

const mockPrisma: any = {
  patientProfile: { findUnique: jest.fn(async () => ({ id: 'patient-1', userId: 'patient-user' })) },
  nursingService: { findUnique: jest.fn(async () => service) },
  serviceShift: { findMany: jest.fn(async () => []) },
  // A service-wide long-stay rule; packages with their own discount must not stack it.
  serviceDurationDiscount: { findMany: jest.fn(async () => [{ minDays: 30, amount: 2000, label: 'Service 30+', isActive: true }]) },
  bookingSlotLock: { findMany: jest.fn(async () => []) },
  carePlan: { findUnique: jest.fn(async ({ where }: any) => [plan, fixedPlan].find((p) => p.id === where.id) ?? null) },
  carePlanLocationPrice: { findMany: jest.fn(async () => []) },
  attendanceSession: { createMany: jest.fn(async ({ data }: any) => { db.sessions.push(...data); return { count: data.length }; }) },
  nursingRequest: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  bookingFee: { createMany: jest.fn(async () => ({ count: 0 })) },
  bookingPaymentSplit: {
    create: jest.fn(async ({ data }: any) => { const row = { id: `split-${db.splits.length + 1}`, ...data }; db.splits.push(row); return row; }),
    findFirst: jest.fn(async ({ where }: any) => db.splits.find((s) => matches(s, where)) ?? null),
    update: jest.fn(async ({ where, data }: any) => Object.assign(db.splits.find((s) => s.id === where.id)!, data)),
    count: jest.fn(async ({ where }: any = {}) => db.splits.filter((s) => matches(s, where)).length),
  },
  serviceBooking: {
    findUnique: jest.fn(async ({ where }: any) => withRelations(findBooking(where))),
    findFirst: jest.fn(async ({ where }: any) => withRelations(db.bookings.find((b) => matches(b, where)) ?? null)),
    findMany: jest.fn(async ({ where }: any) => db.bookings.filter((b) => matches(b, where)).map(withRelations)),
    count: jest.fn(async ({ where }: any) => db.bookings.filter((b) => matches(b, where)).length),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `booking-${db.bookings.length + 1}`, bookingNumber: 1001 + db.bookings.length, createdAt: new Date(),
        isPaid: false, razorpayOrderId: null, razorpayPaymentId: null, status: 'PENDING', ...data };
      delete row.paymentSplits;
      db.bookings.push(row);
      return withRelations(row);
    }),
    update: jest.fn(async ({ where, data }: any) => withRelations(Object.assign(findBooking(where)!, data))),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = db.bookings.filter((b) => matches(b, where));
      hit.forEach((b) => Object.assign(b, data));
      return { count: hit.length };
    }),
  },
  staffProfile: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
};

jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }, logAudit: jest.fn() }));
jest.mock('../../src/utils/redis', () => ({ __esModule: true, default: { incr: jest.fn(), rpush: jest.fn(), expire: jest.fn(), set: jest.fn(), get: jest.fn(), del: jest.fn(), on: jest.fn() }, isRedisReady: () => false }));
jest.mock('../../src/utils/push-notification', () => ({ PushNotificationService: { sendBookingToUser: jest.fn(async () => undefined), sendToUser: jest.fn(async () => undefined) } }));
jest.mock('../../src/config/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../../src/utils/booking-broadcast.util', () => ({ broadcastNewBooking: jest.fn(async () => 0), parseBookingNotesForBroadcast: jest.fn(() => ({})) }));
jest.mock('../../src/modules/instant-visit/instant-visit.service', () => ({
  InstantVisitService: { isInstant: jest.fn(async () => false), onPaymentSettled: jest.fn(async () => false) }, instantTags: jest.fn(async () => new Map()),
}));
jest.mock('../../src/modules/locations/serviceability.service', () => ({ __esModule: true, default: { assertServiceable: jest.fn() } }));
jest.mock('../../src/modules/locations/location-pricing.service', () => {
  const actual = jest.requireActual('../../src/modules/locations/location-pricing.service');
  return { ...actual, resolveServiceArea: jest.fn(async () => null) };
});
jest.mock('../../src/modules/providers/provider-status', () => ({
  assertProviderAvailableForBookingRequest: jest.fn(), assertTakingNewWork: jest.fn(), signInRefusal: jest.fn(), takingNewWork: jest.fn(() => true),
}));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('../../src/modules/crm/lead-capture.service', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('../../src/utils/booking-sync.util', () => ({ syncBookingStatus: jest.fn(), syncBookingSchedule: jest.fn(), syncBookingPayment: jest.fn(), releaseBooking: jest.fn() }));
jest.mock('../../src/utils/patient-service-notify', () => ({ notifyPatientServiceUpdate: jest.fn() }));
jest.mock('../../src/modules/settings/emergency-safety-check', () => ({ enforceEmergencySafetyOnBooking: jest.fn(async (d: any) => d.notes) }));
jest.mock('../../src/modules/uploads/uploads.service', () => ({ UploadsService: {} }));
const mockGateway = { orders: new Map<string, any>(), payments: new Map<string, any>() };
jest.mock('../../src/utils/razorpay', () => ({ razorpay: {
  orders: {
    create: jest.fn(async (o: any) => { const order = { id: `order_${mockGateway.orders.size + 1}`, status: 'created', ...o }; mockGateway.orders.set(order.id, order); return order; }),
    fetch: jest.fn(async (id: string) => mockGateway.orders.get(id)),
    fetchPayments: jest.fn(async () => ({ items: [] })),
  },
  payments: { fetch: jest.fn(async (id: string) => mockGateway.payments.get(id)) },
} }));
jest.mock('../../src/config', () => {
  const actual = jest.requireActual('../../src/config');
  const base = actual.default ?? actual;
  return { __esModule: true, default: { ...base, RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: 'test_secret' } };
});

import { readShiftPackageInput } from '../../src/modules/nursing/shift-package-pricing';
import { quoteLongTerm } from '../../src/modules/nursing/long-term-quote';
import { NursingService } from '../../src/modules/nursing/nursing.service';
import { BookingsService } from '../../src/modules/bookings/bookings.service';
import { PaymentsService } from '../../src/modules/payments/payments.service';

// Monday 30 Nov 2026, 10:00 IST.
const NOW = new Date('2026-11-30T04:30:00.000Z');
const schedule = { startDate: '2026-12-07', endDate: '2027-01-05', weekdays: [0, 1, 2, 3, 4, 5, 6] };

beforeAll(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask'] });
  // 1. The admin's package editor, as it saves.
  Object.assign(plan, readShiftPackageInput({
    name: '7 Days', durationDays: 7, pricingModel: 'SHIFT',
    shiftOptions: [
      { id: 'day12', label: '12 H Day', hours: 12, startTime: '08:00', shiftsPerDay: 1, ratePerShift: 1500 },
      { id: 'night12', label: '12 H Night', hours: 12, startTime: '20:00', shiftsPerDay: 1, ratePerShift: 1700 },
    ],
    discountType: 'PERCENTAGE', discountValue: 5,
    nurseDiscounts: [{ minNurses: 2, type: 'PERCENTAGE', value: 10, label: '2+ caretakers: 10% off' }],
    // The editor's one extra long-stay discount: applies from day 1.
    longStayDiscounts: [{ minDays: 1, type: 'FLAT', value: 3000, label: 'Long-stay discount: ₹3000 off' }],
  }));
});
afterAll(() => jest.useRealTimers());

// What the patient pays for the night shift, 2 nurses, 30 care days:
const base = 1700 * 30 * 2;                         // 102,000
const pkgOff = Math.round(base * 0.05);             //   5,100
const nurseOff = Math.round((base - pkgOff) * 0.1); //   9,690
const longStayOff = 3000;
const TOTAL = base - pkgOff - nurseOff - longStayOff; // 84,210

describe('caretaker shift package: admin → listing → quote → booking → payment success', () => {
  test('the saved package and the patient listing', async () => {
    expect(plan.price).toBe(Math.round(1500 * 7 * 0.95)); // cheapest shift, one nurse: 9,975
    const listed: any = await NursingService.getServiceDetails(SERVICE_ID);
    const pkg = listed.carePlans[0];
    expect(pkg.price).toBe(9975);
    expect(pkg.shiftOptions.map((o: any) => [o.id, o.finalPrice, o.effectivePerDay])).toEqual([
      ['day12', 9975, 1425],
      ['night12', Math.round(1700 * 7 * 0.95), Math.round(1700 * 0.95)],
    ]);
    expect(pkg.nurseDiscounts).toEqual([expect.objectContaining({ minNurses: 2, type: 'PERCENTAGE', value: 10 })]);
    expect(pkg.longStayDiscounts).toEqual([expect.objectContaining({ minDays: 1, type: 'FLAT', value: 3000 })]);
    // The fixed-price package is listed at its own price, with its discount and tier.
    const fixed = listed.carePlans.find((p: any) => p.id === FIXED_ID);
    expect(fixed).toMatchObject({ price: 15000, discountType: 'PERCENTAGE', discountValue: 10 });
    expect(fixed.longStayDiscounts).toEqual([expect.objectContaining({ minDays: 1, value: 5 })]);
    // The offer the website and app show: full price, and the price after the
    // package discount and the extra long-stay discount, for one caretaker.
    expect(pkg.offer).toEqual({
      fullPrice: 10500, finalPrice: 9975 - 3000, saving: 3525, percentOff: 34,
      discountLabel: '5% off', longStayLabel: 'Long-stay discount: ₹3000 off', nurseLabel: '2+ caretakers: 10% off',
    });
    expect(fixed.offer).toEqual({
      fullPrice: 15000, finalPrice: 15000 - 1500 - 675, saving: 2175, percentOff: 15,
      discountLabel: '10% off', longStayLabel: 'Long-stay discount: 5% off', nurseLabel: null,
    });
    // …and it is exactly what a quote for the package as sold charges.
    const asSold = await quoteLongTerm({ nursingServiceId: SERVICE_ID, carePlanId: FIXED_ID,
      schedule: { startDate: '2026-12-07', endDate: '2026-12-16', weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    expect(asSold.total).toBe(fixed.offer.finalPrice);
  });

  test('quote, book at that price, pay online, booking is PAID', async () => {
    // 2. The quote the app shows.
    const quote = await quoteLongTerm({ nursingServiceId: SERVICE_ID, carePlanId: PLAN_ID, packageShiftId: 'night12', nurseCount: 2, schedule });
    expect(quote.schedule).toMatchObject({ careDays: 30, startTime: '20:00' });
    expect(quote.careCharges).toBe(base);
    expect(quote.packageDiscount?.amount).toBe(pkgOff);
    expect(quote.nurseDiscount).toMatchObject({ minNurses: 2, amount: nurseOff, label: '2+ caretakers: 10% off' });
    // The package's own ₹3000, not the service-wide ₹2000, and never both.
    expect(quote.durationDiscount).toMatchObject({ amount: longStayOff, label: 'Long-stay discount: ₹3000 off' });
    expect(quote.packageShift).toMatchObject({ id: 'night12', label: '12 H Night', window: '8:00 PM – 8:00 AM' });
    expect(quote.total).toBe(TOTAL);

    // An unknown shift is refused rather than priced as another.
    await expect(quoteLongTerm({ nursingServiceId: SERVICE_ID, carePlanId: PLAN_ID, packageShiftId: 'gone', schedule }))
      .rejects.toThrow(/no longer offered in this package/);

    // 3. The booking, created as the app sends it, online payment.
    const booking: any = await BookingsService.createBooking('patient-user', {
      serviceType: 'CARETAKER',
      amount: TOTAL,
      paymentMethod: 'ONLINE',
      startLocationLat: 19.1,
      startLocationLng: 72.8,
      scheduledAt: '2026-12-07T14:30:00.000Z',
      notes: JSON.stringify({
        serviceId: SERVICE_ID, serviceName: 'Elderly Caretaker', patientName: 'Pat', pricing: 'CARE_QUOTE_V1',
        carePlanId: PLAN_ID, packageShiftId: 'night12', nurseCount: 2,
        longTermSchedule: schedule, staffGenderPreference: 'FEMALE',
      }),
    });
    expect(Number(booking.amount)).toBe(TOTAL);
    expect(new Date(booking.scheduledAt).toISOString()).toBe('2026-12-07T14:30:00.000Z'); // 8 PM IST
    const notes = JSON.parse(booking.notes);
    expect(notes).toMatchObject({
      packageShiftId: 'night12', shiftName: '12 H Night', nurseCount: 2, durationDays: 30,
      careQuote: { careCharges: base, packageDiscount: pkgOff, nurseDiscount: nurseOff, durationDiscount: longStayOff, total: TOTAL },
    });
    expect(booking.isPaid).toBe(false);

    // A total the patient was not shown is refused with the current quote.
    await expect(BookingsService.createBooking('patient-user', {
      serviceType: 'CARETAKER', amount: TOTAL - 500, paymentMethod: 'ONLINE', startLocationLat: 19.1, startLocationLng: 72.8,
      scheduledAt: '2026-12-07T14:30:00.000Z',
      notes: JSON.stringify({ serviceId: SERVICE_ID, pricing: 'CARE_QUOTE_V1', carePlanId: PLAN_ID, packageShiftId: 'night12',
        nurseCount: 2, longTermSchedule: schedule, staffGenderPreference: 'FEMALE' }),
    })).rejects.toMatchObject({ code: 'PRICE_CHANGED' });

    // 4. Payment: an order for exactly the booking amount …
    const order: any = await PaymentsService.createOrder(booking.id, 'SERVICE', 'patient-user');
    expect(order.amount).toBe(TOTAL * 100);
    expect(order.keyId).toBe('rzp_test_key');

    // … the gateway captures it and the app sends the signed callback.
    const paymentId = 'pay_test_1';
    mockGateway.payments.set(paymentId, { id: paymentId, order_id: order.id, status: 'captured', currency: 'INR', amount: TOTAL * 100 });
    const signature = crypto.createHmac('sha256', 'test_secret').update(`${order.id}|${paymentId}`).digest('hex');
    const paid: any = await PaymentsService.verifyPayment(booking.id, 'SERVICE', order.id, paymentId, signature, 'patient-user');

    // 5. Payment success: the booking is paid, at the quoted amount.
    expect(paid.isPaid).toBe(true);
    expect(paid.paymentStatus).toBe('PAID');
    expect(paid.razorpayPaymentId).toBe(paymentId);
    expect(Number(paid.amount)).toBe(TOTAL);
    expect(db.splits.filter((s) => s.bookingId === booking.id)).toEqual([
      expect.objectContaining({ method: 'ONLINE', amount: TOTAL, status: 'PAID', reference: paymentId }),
    ]);

    // A forged signature never settles anything.
    await expect(PaymentsService.verifyPayment(booking.id, 'SERVICE', order.id, 'pay_x', 'ab'.repeat(32), 'patient-user'))
      .rejects.toThrow(/Invalid payment signature/);
  });

  test('fixed-price package: its discount and its own long stay, booked and paid', async () => {
    // 20 days at the package's daily rate (₹15,000 / 10 = ₹1,500), 1 nurse.
    const sched = { startDate: '2026-12-07', endDate: '2026-12-26', weekdays: [0, 1, 2, 3, 4, 5, 6] };
    const care = 1500 * 20;                            // 30,000
    const pkgOff = care * 0.1;                         //  3,000 (10% package discount)
    const longStay = Math.round((care - pkgOff) * 0.05); // 1,350 (extra long-stay 5%)
    const due = care - pkgOff - longStay;              // 25,650

    const quote = await quoteLongTerm({ nursingServiceId: SERVICE_ID, carePlanId: FIXED_ID, nurseCount: 1, schedule: sched });
    expect(quote.schedule.careDays).toBe(20);
    expect(quote.careCharges).toBe(care);
    expect(quote.packageDiscount).toEqual({ type: 'PERCENTAGE', value: 10, amount: pkgOff });
    expect(quote.nurseDiscount).toBeNull();
    expect(quote.durationDiscount).toMatchObject({ minDays: 1, amount: longStay, label: 'Long-stay discount: 5% off' });
    expect(quote.total).toBe(due);

    // The extra long-stay discount is not a threshold: a shorter booking gets it too.
    const short = await quoteLongTerm({ nursingServiceId: SERVICE_ID, carePlanId: FIXED_ID, schedule: { ...sched, endDate: '2026-12-16' } });
    expect(short.schedule.careDays).toBe(10);
    expect(short.packageDiscount?.amount).toBe(1500);
    expect(short.durationDiscount?.amount).toBe(675);
    expect(short.total).toBe(15000 - 1500 - 675); // 12,825
    // The service-wide long-stay rule (₹2000 at 30+ days in this service) is not
    // added on top: the package's own discount replaces it.

    const booking: any = await BookingsService.createBooking('patient-user', {
      serviceType: 'CARETAKER', amount: due, paymentMethod: 'ONLINE', startLocationLat: 19.1, startLocationLng: 72.8,
      scheduledAt: '2026-12-07T02:30:00.000Z',
      notes: JSON.stringify({ serviceId: SERVICE_ID, serviceName: 'Elderly Caretaker', pricing: 'CARE_QUOTE_V1',
        carePlanId: FIXED_ID, nurseCount: 1, longTermSchedule: sched, staffGenderPreference: 'MALE' }),
    });
    expect(Number(booking.amount)).toBe(due);
    expect(JSON.parse(booking.notes).careQuote).toMatchObject({ careCharges: care, packageDiscount: pkgOff, durationDiscount: longStay, total: due });

    const order: any = await PaymentsService.createOrder(booking.id, 'SERVICE', 'patient-user');
    expect(order.amount).toBe(due * 100);
    const paymentId = 'pay_test_fixed';
    mockGateway.payments.set(paymentId, { id: paymentId, order_id: order.id, status: 'captured', currency: 'INR', amount: due * 100 });
    const signature = crypto.createHmac('sha256', 'test_secret').update(`${order.id}|${paymentId}`).digest('hex');
    const paid: any = await PaymentsService.verifyPayment(booking.id, 'SERVICE', order.id, paymentId, signature, 'patient-user');
    expect(paid).toMatchObject({ isPaid: true, paymentStatus: 'PAID', razorpayPaymentId: paymentId });
    expect(Number(paid.amount)).toBe(due);

    // A payment captured for a different amount does not settle the booking.
    const other: any = await BookingsService.createBooking('patient-user', {
      serviceType: 'CARETAKER', amount: due, paymentMethod: 'ONLINE', startLocationLat: 19.1, startLocationLng: 72.8,
      scheduledAt: '2026-12-07T02:30:00.000Z',
      notes: JSON.stringify({ serviceId: SERVICE_ID, pricing: 'CARE_QUOTE_V1', carePlanId: FIXED_ID, nurseCount: 1,
        longTermSchedule: sched, staffGenderPreference: 'MALE' }),
    });
    const order2: any = await PaymentsService.createOrder(other.id, 'SERVICE', 'patient-user');
    mockGateway.payments.set('pay_short', { id: 'pay_short', order_id: order2.id, status: 'captured', currency: 'INR', amount: 100 });
    const sig2 = crypto.createHmac('sha256', 'test_secret').update(`${order2.id}|pay_short`).digest('hex');
    await expect(PaymentsService.verifyPayment(other.id, 'SERVICE', order2.id, 'pay_short', sig2, 'patient-user'))
      .rejects.toThrow(/not captured for the expected order and amount/);
    expect(db.bookings.find((b) => b.id === other.id)?.isPaid).toBe(false);
  });
});
