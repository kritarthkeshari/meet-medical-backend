import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../../src/utils/razorpay', () => ({ razorpay: {
  payments: { fetch: jest.fn(), all: jest.fn(), fetchMultipleRefund: jest.fn() },
  refunds: { fetch: jest.fn(), all: jest.fn() },
  orders: { fetch: jest.fn(), fetchPayments: jest.fn(), create: jest.fn() },
  qrCode: { all: jest.fn() },
} }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }, logAudit: jest.fn() }));
jest.mock('../../src/modules/notifications/notifications.service', () => ({ NotificationsService: { sendNotificationToUser: jest.fn(async () => {}) } }));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('../../src/modules/crm/lead-capture.service', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('../../src/utils/push-notification', () => ({ PushNotificationService: { sendToUser: jest.fn(), sendBookingToUser: jest.fn() } }));
jest.mock('../../src/utils/booking-broadcast.util', () => ({ broadcastNewBooking: jest.fn(), parseBookingNotesForBroadcast: jest.fn(() => ({})) }));
jest.mock('../../src/modules/settings/settings.service', () => ({ SettingsService: { getPaymentConfig: jest.fn(async () => ({})) } }));
jest.mock('../../src/utils/redis', () => ({ __esModule: true, default: { on: jest.fn(), get: jest.fn(), set: jest.fn() }, isRedisReady: () => false }));
jest.mock('../../src/modules/uploads/uploads.service', () => ({ UploadsService: {} }));
jest.mock('../../src/utils/booking-lifecycle-notify', () => ({ notifyBookingCancelled: jest.fn(), notifyBookingRescheduled: jest.fn() }));
jest.mock('../../src/utils/patient-service-notify', () => ({ notifyPatientServiceUpdate: jest.fn() }));
import prisma from '../../src/utils/prisma';
import axios from 'axios';
import config from '../../src/config';
import { razorpay } from '../../src/utils/razorpay';
import { authenticate, restrictTo } from '../../src/middleware/auth.middleware';
import { BookingRefundService } from '../../src/modules/payments/booking-refund.service';
import { PaymentsController } from '../../src/modules/payments/payments.controller';
import { PaymentsService } from '../../src/modules/payments/payments.service';
import { classifyStored } from '../../src/modules/payments/razorpay-ledger.service';
import { runAutomation, runLedgerCycle, saveAutomationSettings, readAutomationSettings } from '../../src/modules/payments/razorpay-automation.service';
import { RazorpayRefundService } from '../../src/modules/payments/razorpay-refund.service';
import razorpayAdminRoutes from '../../src/modules/payments/razorpay-admin.routes';

const app = express();
app.use(express.json({ verify: (req: any, _res, buffer) => { req.rawBody = buffer.toString(); } }));
app.post('/webhook', PaymentsController.webhook);
app.use('/admin/razorpay-payments', authenticate, restrictTo('ADMIN' as any), razorpayAdminRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode ?? 500).json({ message: error.message }));

/** A stand-in for Razorpay that enforces what the real one enforces. */
const gateway = {
  payments: new Map<string, any>(),
  refunds: new Map<string, any>(),
  keys: new Map<string, any>(),
  refundCalls: 0,
  nextRefundError: null as any,
  refundStatus: 'processed',
};
const old = (hours = 2) => Math.floor(Date.now() / 1000) - hours * 3600;
const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
function gatewayPayment(amount: number, over: any = {}) {
  const payment = { id: newId('pay'), order_id: newId('order'), amount, amount_refunded: 0, currency: 'INR', status: 'captured',
    refund_status: null, method: 'upi', email: 'p@example.test', contact: '+919000000000', notes: {}, created_at: old(), ...over };
  gateway.payments.set(payment.id, payment);
  return payment;
}
const refunded = (paymentId: string) => [...gateway.refunds.values()].filter((r) => r.payment_id === paymentId);

let adminToken: string, patientToken: string, patientId: string, patientUserId: string, adminId: string;
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const admin = () => ({ post: (url: string, body: any = {}) => request(app).post(`/admin/razorpay-payments${url}`).set(as(adminToken)).send(body),
  get: (url: string) => request(app).get(`/admin/razorpay-payments${url}`).set(as(adminToken)) });
const refundBody = (over: any = {}) => ({ reason: 'Patient asked for a refund', idempotencyKey: crypto.randomUUID(), ...over });
const sign = (body: string) => crypto.createHmac('sha256', config.RAZORPAY_WEBHOOK_SECRET!).update(body).digest('hex');
const webhook = (event: any) => { const body = JSON.stringify(event); return request(app).post('/webhook').set('x-razorpay-signature', sign(body)).set('Content-Type', 'application/json').send(body); };
const captured = (payment: any) => ({ event: 'payment.captured', payload: { payment: { entity: payment } } });

async function serviceBooking(payment: any, over: any = {}) {
  const id = crypto.randomUUID();
  const settled = over.settled !== false;
  return prisma.serviceBooking.create({ data: { id, patientId, serviceType: 'NURSE_VISIT', status: over.status ?? 'ACCEPTED',
    scheduledAt: new Date(), startLocationLat: 0, startLocationLng: 0, amount: payment.amount / 100, paymentMethod: 'ONLINE',
    paymentStatus: settled ? 'PAID' : 'UNPAID', isPaid: settled, razorpayOrderId: payment.order_id, razorpayPaymentId: settled ? payment.id : null,
    paymentSplits: { create: [{ method: 'ONLINE', amount: payment.amount / 100, status: settled ? 'PAID' : 'PENDING', reference: settled ? payment.id : null }] } } });
}
async function ledger(payment: any) {
  const res = await admin().post('/sync', { from: new Date(Date.now() - 86_400_000).toISOString() });
  expect(res.status).toBe(200);
  return prisma.razorpayPayment.findUniqueOrThrow({ where: { id: payment.id } });
}

beforeAll(async () => {
  const database = new URL(process.env.DATABASE_URL!);
  if (process.env.REFUNDS_REAL_DB !== '1' || database.hostname !== '127.0.0.1' || database.port !== process.env.REFUND_TEST_PORT || !database.pathname.startsWith('/docnity_razorpay_test_')) throw Error('Isolated database required');
  const patient = await prisma.user.create({ data: { name: 'Asha Patient', phone: '+919111111111', role: 'PATIENT', patientProfile: { create: {} } }, include: { patientProfile: true } });
  const adminUser = await prisma.user.create({ data: { name: 'Ravi Admin', phone: '+919222222222', role: 'ADMIN' } });
  patientId = patient.patientProfile!.id; patientUserId = patient.id; adminId = adminUser.id;
  const tokenFor = (user: { id: string; role: string }) => jwt.sign({ id: user.id, userId: user.id, role: user.role }, config.JWT_SECRET, { expiresIn: '1h' });
  adminToken = tokenFor(adminUser); patientToken = tokenFor(patient);
});

beforeEach(() => {
  gateway.payments.clear(); gateway.refunds.clear(); gateway.keys.clear();
  gateway.refundCalls = 0; gateway.nextRefundError = null; gateway.refundStatus = 'processed';
  (config as any).BOOKING_AUTO_REFUNDS_ENABLED = false;
  const list = (rows: any[], params: any) => ({ items: rows.slice(params.skip ?? 0, (params.skip ?? 0) + (params.count ?? 10)) });
  (razorpay.payments.fetch as jest.Mock).mockImplementation(async (id) => { const p = gateway.payments.get(id); if (!p) throw { statusCode: 400, error: { description: 'The id provided does not exist' } }; return { ...p }; });
  (razorpay.payments.all as jest.Mock).mockImplementation(async (params) => list([...gateway.payments.values()], params));
  (razorpay.refunds.all as jest.Mock).mockImplementation(async (params) => list([...gateway.refunds.values()], params));
  (razorpay.payments.fetchMultipleRefund as jest.Mock).mockImplementation(async (id) => ({ items: refunded(id) }));
  (razorpay.refunds.fetch as jest.Mock).mockImplementation(async (id) => gateway.refunds.get(id));
  (razorpay.orders.fetch as jest.Mock).mockResolvedValue({ notes: {}, receipt: null });
  (razorpay.qrCode.all as jest.Mock).mockResolvedValue({ items: [] });
  (axios.post as jest.Mock).mockImplementation(async (url: string, body: any, options: any) => {
    const key = options.headers['X-Refund-Idempotency'];
    if (gateway.keys.has(key)) return { data: gateway.keys.get(key) };
    if (gateway.nextRefundError) { const error = gateway.nextRefundError; gateway.nextRefundError = null; throw error; }
    const paymentId = decodeURIComponent(url.split('/payments/')[1].split('/')[0]);
    const payment = gateway.payments.get(paymentId);
    if (payment.amount_refunded + body.amount > payment.amount) {
      throw { response: { status: 400, data: { error: { description: 'The total refund amount is greater than the refund payment amount' } } } };
    }
    gateway.refundCalls += 1;
    payment.amount_refunded += body.amount;
    payment.refund_status = payment.amount_refunded === payment.amount ? 'full' : 'partial';
    if (payment.amount_refunded === payment.amount) payment.status = 'refunded';
    const refund = { id: newId('rfnd'), payment_id: paymentId, amount: body.amount, currency: 'INR', status: gateway.refundStatus, notes: body.notes, created_at: old(0) };
    gateway.refunds.set(refund.id, refund); gateway.keys.set(key, refund);
    return { data: refund };
  });
});

afterAll(async () => { await prisma.$disconnect(); });

describe('finding every payment', () => {
  test('sync finds a capture no webhook or callback ever reported, and flags it', async () => {
    const orphan = gatewayPayment(50000);
    expect(await prisma.razorpayPayment.findUnique({ where: { id: orphan.id } })).toBeNull();
    const row = await ledger(orphan);
    expect(row).toMatchObject({ status: 'captured', amountPaise: 50000, purpose: 'UNKNOWN', flag: 'CAPTURED_NO_BOOKING', needsAttention: true, source: 'SYNC' });
    const list = await admin().get('/?attention=true&search=' + orphan.id);
    expect(list.body.data.payments.map((p: any) => p.id)).toEqual([orphan.id]);
  });

  test('a captured webhook with no booking is recorded and acknowledged, not retried forever', async () => {
    const orphan = gatewayPayment(40000);
    const res = await webhook(captured(orphan));
    expect(res.status).toBe(200);
    const row = await prisma.razorpayPayment.findUniqueOrThrow({ where: { id: orphan.id } });
    expect(row).toMatchObject({ source: 'WEBHOOK', flag: 'CAPTURED_NO_BOOKING' });
  });

  test('a booking that settled normally lists with its patient, service and link, unflagged', async () => {
    const payment = gatewayPayment(60000);
    const booking = await serviceBooking(payment);
    const row = await ledger(payment);
    expect(row).toMatchObject({ purpose: 'BOOKING', service: 'NURSE_VISIT', bookingId: booking.id, bookingType: 'SERVICE', linkSettled: true, patientName: 'Asha Patient', flag: null, needsAttention: false });
    const byName = await admin().get(`/?service=NURSE_VISIT&search=${booking.id}`);
    expect(byName.body.data.payments).toHaveLength(1);
    expect(byName.body.data.payments[0]).toMatchObject({ id: payment.id, amount: 600 });
  });

  test('a late, older webhook cannot undo a newer payment state', async () => {
    const payment = gatewayPayment(30000);
    await ledger(payment);
    await webhook({ event: 'payment.failed', payload: { payment: { entity: { ...payment, status: 'failed' } } } });
    expect((await prisma.razorpayPayment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('captured');
  });

  test('a missed settlement is flagged, and retrying it pays the booking without refunding', async () => {
    const payment = gatewayPayment(70000);
    const booking = await serviceBooking(payment, { settled: false, status: 'PENDING' });
    const row = await ledger(payment);
    expect(row.flag).toBe('CAPTURED_NOT_SETTLED');
    const res = await admin().post(`/${payment.id}/retry-settlement`, { reason: 'Callback was lost' });
    expect(res.status).toBe(200);
    expect(await prisma.serviceBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({ isPaid: true, razorpayPaymentId: payment.id });
    expect((await prisma.razorpayPayment.findUniqueOrThrow({ where: { id: payment.id } })).flag).toBeNull();
    expect(gateway.refundCalls).toBe(0);
    const action = await prisma.razorpayPaymentAction.findFirstOrThrow({ where: { paymentId: payment.id, action: 'SETTLEMENT_RETRIED' } });
    expect(action).toMatchObject({ actorUserId: adminId, actorName: 'Ravi Admin', reason: 'Callback was lost' });
  });

  test('reviewing hides a flag until a different problem appears', async () => {
    const orphan = gatewayPayment(25000);
    await ledger(orphan);
    await admin().post(`/${orphan.id}/review`, { reason: 'Known test payment' });
    await classifyStored(orphan.id);
    expect(await prisma.razorpayPayment.findUniqueOrThrow({ where: { id: orphan.id } })).toMatchObject({ flag: 'CAPTURED_NO_BOOKING', needsAttention: false, reviewedByName: 'Ravi Admin' });
    await prisma.razorpayPayment.update({ where: { id: orphan.id }, data: { reviewedFlag: 'SOMETHING_ELSE' } });
    await classifyStored(orphan.id);
    expect((await prisma.razorpayPayment.findUniqueOrThrow({ where: { id: orphan.id } })).needsAttention).toBe(true);
  });
});

describe('refunds', () => {
  test('partial then full never exceeds the amount paid, and records who and why', async () => {
    const payment = gatewayPayment(10000);
    await ledger(payment);
    const part = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 4000, reason: 'Part of the visit was cancelled' }));
    expect(part.status).toBe(201);
    expect(part.body.data).toMatchObject({ status: 'PROCESSED', amountPaise: 4000, requestedByName: 'Ravi Admin', reason: 'Part of the visit was cancelled', source: 'ADMIN' });

    const tooMuch = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 6001 }));
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.message).toContain('₹60.00');

    const rest = await admin().post(`/${payment.id}/refunds`, refundBody({ full: true }));
    expect(rest.body.data).toMatchObject({ status: 'PROCESSED', amountPaise: 6000 });

    const nothingLeft = await admin().post(`/${payment.id}/refunds`, refundBody({ full: true }));
    expect(nothingLeft.status).toBe(400);
    expect(gateway.payments.get(payment.id).amount_refunded).toBe(10000);

    const detail = await admin().get(`/${payment.id}`);
    expect(detail.body.data.payment).toMatchObject({ status: 'refunded', amountRefundedPaise: 10000 });
    expect(detail.body.data.refunds ?? detail.body.data.payment.refunds).toHaveLength(2);
    expect(detail.body.data.refundablePaise).toBe(0);
    expect(detail.body.data.actions.filter((a: any) => a.action === 'REFUND_REQUESTED').map((a: any) => a.actorName)).toEqual(['Ravi Admin', 'Ravi Admin']);
  });

  test('the same request id refunds once, and cannot be reused for another amount', async () => {
    const payment = gatewayPayment(10000);
    await ledger(payment);
    const idempotencyKey = crypto.randomUUID();
    const first = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 3000, idempotencyKey }));
    const again = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 3000, idempotencyKey }));
    expect(again.body.data.id).toBe(first.body.data.id);
    expect(gateway.refundCalls).toBe(1);
    const other = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 2000, idempotencyKey }));
    expect(other.status).toBe(409);
    expect(gateway.refundCalls).toBe(1);
  });

  test('parallel refunds from two admins cannot add up past the amount paid', async () => {
    const payment = gatewayPayment(10000);
    await ledger(payment);
    const results = await Promise.all(Array.from({ length: 5 }, () => admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 6000 }))));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(gateway.refundCalls).toBe(1);
    expect(gateway.payments.get(payment.id).amount_refunded).toBe(6000);
  });

  test('a refund on an open booking needs confirmation, and full refund marks it returned without cancelling', async () => {
    const payment = gatewayPayment(10000);
    const booking = await serviceBooking(payment);
    await ledger(payment);
    const blocked = await admin().post(`/${payment.id}/refunds`, refundBody({ full: true }));
    expect(blocked.status).toBe(409);
    expect(gateway.refundCalls).toBe(0);
    const done = await admin().post(`/${payment.id}/refunds`, refundBody({ full: true, acknowledgeRisk: true }));
    expect(done.status).toBe(201);
    expect(await prisma.serviceBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({ status: 'ACCEPTED', paymentStatus: 'REFUNDED', isPaid: false });
    const split = await prisma.bookingPaymentSplit.findFirstOrThrow({ where: { bookingId: booking.id } });
    expect(split.status).toBe('REFUNDED');
    const summary = await BookingRefundService.summary(booking.id);
    expect(summary).toEqual([expect.objectContaining({ method: 'ONLINE', amount: 100, status: 'PROCESSED', destination: 'ORIGINAL_PAYMENT_SOURCE' })]);
  });

  test('refunding a duplicate capture leaves the booking and its real payment alone', async () => {
    const real = gatewayPayment(10000);
    const booking = await serviceBooking(real);
    const duplicate = gatewayPayment(10000, { order_id: real.order_id });
    expect((await ledger(duplicate)).flag).toBe('DUPLICATE_PAYMENT');
    const res = await admin().post(`/${duplicate.id}/refunds`, refundBody({ full: true }));
    expect(res.status).toBe(201);
    expect(await prisma.serviceBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({ isPaid: true, paymentStatus: 'PAID', razorpayPaymentId: real.id });
  });

  test('an uncaptured or failed payment cannot be refunded', async () => {
    const failed = gatewayPayment(10000, { status: 'failed' });
    await ledger(failed);
    const res = await admin().post(`/${failed.id}/refunds`, refundBody({ full: true }));
    expect(res.status).toBe(400);
    expect(gateway.refundCalls).toBe(0);
  });

  test('a timed-out request retries under the same id and does not pay twice', async () => {
    const payment = gatewayPayment(10000);
    await ledger(payment);
    // The refund lands at Razorpay, but the response never reaches us.
    (axios.post as jest.Mock).mockImplementationOnce(async (url: string, body: any, options: any) => {
      const refund = { id: newId('rfnd'), payment_id: payment.id, amount: body.amount, currency: 'INR', status: 'processed', notes: body.notes };
      gateway.refunds.set(refund.id, refund); gateway.keys.set(options.headers['X-Refund-Idempotency'], refund);
      gateway.payments.get(payment.id).amount_refunded += body.amount; gateway.refundCalls += 1;
      throw new Error('socket hang up');
    });
    const res = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 5000 }));
    expect(res.body.data.status).toBe('RETRY');
    await prisma.razorpayRefund.update({ where: { id: res.body.data.id }, data: { nextAttemptAt: new Date(0) } });
    await RazorpayRefundService.drain();
    expect(await prisma.razorpayRefund.findUniqueOrThrow({ where: { id: res.body.data.id } })).toMatchObject({ status: 'PROCESSED' });
    expect(gateway.refundCalls).toBe(1);
    expect(gateway.payments.get(payment.id).amount_refunded).toBe(5000);
  });

  test('a definite refusal goes to review, keeps its claim until voided, and is flagged', async () => {
    const payment = gatewayPayment(10000);
    await ledger(payment);
    gateway.nextRefundError = { response: { status: 400, data: { error: { description: 'Refund not allowed for this payment' } } } };
    const res = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 8000 }));
    expect(res.body.data).toMatchObject({ status: 'REVIEW', lastError: 'Refund not allowed for this payment' });
    expect((await prisma.razorpayPayment.findUniqueOrThrow({ where: { id: payment.id } })).flag).toBe('REFUND_STUCK');

    const held = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 8000 }));
    expect(held.status).toBe(400);

    const voided = await admin().post(`/refunds/${res.body.data.id}/void`, { reason: 'Razorpay refused, trying again' });
    expect(voided.body.data.status).toBe('VOIDED');
    const retried = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 8000 }));
    expect(retried.body.data.status).toBe('PROCESSED');
  });

  test('a gateway refund that later fails releases its amount through the webhook', async () => {
    const payment = gatewayPayment(10000);
    await ledger(payment);
    gateway.refundStatus = 'pending';
    const res = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 10000 }));
    expect(res.body.data.status).toBe('SUBMITTED');
    const refund = gateway.refunds.get(res.body.data.gatewayRefundId);
    refund.status = 'failed';
    const live = gateway.payments.get(payment.id); live.amount_refunded = 0; live.status = 'captured';
    expect((await webhook({ event: 'refund.failed', payload: { refund: { entity: refund }, payment: { entity: live } } })).status).toBe(200);
    expect((await prisma.razorpayRefund.findUniqueOrThrow({ where: { id: res.body.data.id } })).status).toBe('FAILED');
    expect((await admin().get(`/${payment.id}`)).body.data.refundablePaise).toBe(10000);
  });

  test('a dashboard refund is mirrored into history and counts against the limit', async () => {
    const payment = gatewayPayment(10000);
    await ledger(payment);
    const live = gateway.payments.get(payment.id); live.amount_refunded = 7000; live.refund_status = 'partial';
    const external = { id: newId('rfnd'), payment_id: payment.id, amount: 7000, currency: 'INR', status: 'processed', notes: {} };
    gateway.refunds.set(external.id, external);
    await ledger(payment);
    expect(await prisma.razorpayRefund.findUniqueOrThrow({ where: { gatewayRefundId: external.id } })).toMatchObject({ source: 'EXTERNAL', status: 'PROCESSED', amountPaise: 7000 });
    const res = await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 3001 }));
    expect(res.status).toBe(400);
    expect((await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 3000 }))).status).toBe(201);
  });
});

describe('working alongside cancellation refunds', () => {
  async function cancelled(amount = 10000) {
    const payment = gatewayPayment(amount);
    const booking = await serviceBooking(payment, { status: 'ACCEPTED' });
    await prisma.$transaction(async (tx) => {
      await tx.serviceBooking.update({ where: { id: booking.id }, data: { status: 'CANCELLED' } });
      await BookingRefundService.enqueue(tx, booking.id, 'Patient cancelled');
    });
    await ledger(payment);
    return { payment, booking, intent: await prisma.bookingRefund.findFirstOrThrow({ where: { bookingId: booking.id, method: 'ONLINE' } }) };
  }

  test('with automatic refunds off, nothing moves until an admin releases the queued refund', async () => {
    const { payment, booking, intent } = await cancelled();
    await BookingRefundService.drain();
    expect(gateway.refundCalls).toBe(0);

    const blocked = await admin().post(`/${payment.id}/refunds`, refundBody({ full: true }));
    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toContain('already queued');
    expect(gateway.refundCalls).toBe(0);

    const released = await admin().post(`/${payment.id}/release-refund`, { bookingRefundId: intent.id, reason: 'Checked with the patient' });
    expect(released.body.data.status).toBe('PROCESSED');
    expect(gateway.refundCalls).toBe(1);
    expect(await prisma.serviceBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({ paymentStatus: 'REFUNDED', isPaid: false });
    expect(await prisma.razorpayRefund.findFirstOrThrow({ where: { paymentId: payment.id } })).toMatchObject({ source: 'CANCELLATION', bookingRefundId: intent.id });
    expect(await prisma.razorpayPaymentAction.findFirstOrThrow({ where: { paymentId: payment.id, action: 'CANCELLATION_REFUND_RELEASED' } })).toMatchObject({ actorName: 'Ravi Admin' });
  });

  test('a queued refund long overdue is flagged', async () => {
    const { payment, intent } = await cancelled();
    await prisma.bookingRefund.update({ where: { id: intent.id }, data: { createdAt: new Date(Date.now() - 2 * 3_600_000) } });
    expect((await classifyStored(payment.id))?.flag).toBe('REFUND_STUCK');
  });

  test('an intent stuck in review closes once the admin refunds the whole payment', async () => {
    const { payment, booking, intent } = await cancelled();
    await prisma.bookingRefund.update({ where: { id: intent.id }, data: { status: 'REVIEW', lastError: 'Earlier failure' } });
    const res = await admin().post(`/${payment.id}/refunds`, refundBody({ full: true }));
    expect(res.body.data.status).toBe('PROCESSED');
    expect(await prisma.bookingRefund.findUniqueOrThrow({ where: { id: intent.id } })).toMatchObject({ status: 'PROCESSED' });
    expect(await prisma.serviceBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({ paymentStatus: 'REFUNDED', isPaid: false });
    expect(gateway.refundCalls).toBe(1);
  });

  test('the cancellation worker will not send a full refund over an admin part refund', async () => {
    const { payment, intent } = await cancelled();
    await prisma.bookingRefund.update({ where: { id: intent.id }, data: { status: 'REVIEW' } });
    await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 4000 }));
    expect(gateway.refundCalls).toBe(1);
    const res = await admin().post(`/${payment.id}/release-refund`, { bookingRefundId: intent.id, reason: 'Trying to send the rest' });
    expect(res.body.data.status).toBe('REVIEW');
    expect(res.body.data.lastError).toContain('refunded separately');
    expect(gateway.refundCalls).toBe(1);
  });
});

describe('automation', () => {
  /** Makes an orphan old enough, in every way a rule checks, to be acted on. */
  async function ripeOrphan(amount = 10000) {
    const orphan = gatewayPayment(amount, { created_at: Math.floor(Date.now() / 1000) - 7200 });
    await ledger(orphan);
    await prisma.razorpayPayment.update({ where: { id: orphan.id }, data: { flaggedSince: new Date(Date.now() - 48 * 3_600_000) } });
    return orphan;
  }
  const settle = jest.fn(async () => {});
  const actor = { type: 'ADMIN' as const, userId: 'x', name: 'Ravi Admin' };
  async function enable(over: any = {}) {
    await saveAutomationSettings({ enabled: true, dryRun: false, maxRefundsPerDay: 50,
      rules: { REFUND_NO_BOOKING: { enabled: true, afterHours: 24 } }, ...over }, actor, 'Turning on for the test');
    // Treat it as switched on a day ago, so test payments count as captured after it.
    const row = await prisma.appConfig.findUniqueOrThrow({ where: { key: 'RAZORPAY_AUTOMATION' } });
    await prisma.appConfig.update({ where: { key: 'RAZORPAY_AUTOMATION' }, data: { value: JSON.stringify({ ...JSON.parse(row.value), enabledAt: new Date(Date.now() - 86_400_000).toISOString() }) } });
  }
  beforeEach(async () => {
    await prisma.appConfig.deleteMany({ where: { key: 'RAZORPAY_AUTOMATION' } });
    await prisma.razorpayRefund.deleteMany({ where: { source: 'AUTOMATION' } });
    await prisma.razorpayPaymentAction.deleteMany({ where: { action: { startsWith: 'AUTO_' } } });
    // Older tests leave flagged orphans. They must not count towards these rules.
    await prisma.razorpayPayment.updateMany({ where: { flag: { not: null } }, data: { needsAttention: false } });
  });

  test('defaults to off, with every rule off and dry run on', async () => {
    const settings = await readAutomationSettings();
    expect(settings).toMatchObject({ enabled: false, dryRun: true, enabledAt: null });
    expect(Object.values(settings.rules).every((rule) => !rule.enabled)).toBe(true);
    await ripeOrphan();
    expect(await runAutomation(settle)).toEqual({ ran: false });
    expect(gateway.refundCalls).toBe(0);
  });

  test('a rule left off does nothing even with the master switch on', async () => {
    await enable({ rules: {} });
    await ripeOrphan();
    await runAutomation(settle);
    expect(gateway.refundCalls).toBe(0);
  });

  test('dry run logs what it would do, once, and moves nothing', async () => {
    await enable({ dryRun: true });
    const orphan = await ripeOrphan();
    await runAutomation(settle);
    await runAutomation(settle);
    expect(gateway.refundCalls).toBe(0);
    expect(await prisma.razorpayPaymentAction.count({ where: { paymentId: orphan.id, action: 'AUTO_REFUND_DRY_RUN' } })).toBe(1);
  });

  test('live, an old orphan is refunded in full exactly once and attributed to the rule', async () => {
    await enable();
    const orphan = await ripeOrphan();
    await runAutomation(settle);
    await runAutomation(settle);
    expect(gateway.refundCalls).toBe(1);
    expect(await prisma.razorpayRefund.findFirstOrThrow({ where: { paymentId: orphan.id } })).toMatchObject({ source: 'AUTOMATION', ruleKey: 'REFUND_NO_BOOKING', status: 'PROCESSED', amountPaise: 10000, requestedByName: 'Automation' });
  });

  test('an orphan too recently flagged waits', async () => {
    await enable();
    const orphan = gatewayPayment(10000);
    await ledger(orphan);
    await runAutomation(settle);
    expect(gateway.refundCalls).toBe(0);
  });

  test('payments captured before the switch went on are held, however old', async () => {
    await saveAutomationSettings({ enabled: true, dryRun: false, rules: { REFUND_NO_BOOKING: { enabled: true, afterHours: 24 } } }, actor, 'Turning on now');
    const orphan = await ripeOrphan();
    await runAutomation(settle);
    expect(gateway.refundCalls).toBe(0);
    expect(await prisma.razorpayPaymentAction.findFirstOrThrow({ where: { paymentId: orphan.id, action: 'AUTO_REFUND_HELD' } })).toMatchObject({ reason: 'Captured before automation was switched on' });
  });

  test('per-refund and daily limits hold payments back for an admin', async () => {
    await enable({ maxAmountPaise: 5000 });
    const big = await ripeOrphan(10000);
    await runAutomation(settle);
    expect(gateway.refundCalls).toBe(0);
    expect(await prisma.razorpayPaymentAction.findFirstOrThrow({ where: { paymentId: big.id, action: 'AUTO_REFUND_HELD' } })).toMatchObject({ reason: 'Above the per-refund limit' });
    await enable({ maxRefundsPerDay: 1 });
    await ripeOrphan(1000); await ripeOrphan(1000);
    await prisma.razorpayPayment.update({ where: { id: big.id }, data: { needsAttention: false } });
    await runAutomation(settle);
    expect(gateway.refundCalls).toBe(1);
  });

  test('a payment an admin reviewed is left alone', async () => {
    await enable();
    const orphan = await ripeOrphan();
    await admin().post(`/${orphan.id}/review`, { reason: 'Keeping this one' });
    await runAutomation(settle);
    expect(gateway.refundCalls).toBe(0);
  });

  test('a booking appearing just before the refund stops the rule', async () => {
    await enable();
    const orphan = await ripeOrphan();
    await serviceBooking(orphan);
    await runAutomation(settle);
    expect(gateway.refundCalls).toBe(0);
  });

  test('the full worker cycle with automation off pulls and flags, and refunds nothing', async () => {
    const orphan = gatewayPayment(10000);
    await runLedgerCycle();
    expect((await prisma.razorpayPayment.findUniqueOrThrow({ where: { id: orphan.id } })).flag).toBe('CAPTURED_NO_BOOKING');
    expect(gateway.refundCalls).toBe(0);
  });

  test('settings changes are validated, and logged with who and why', async () => {
    const bad = await request(app).put('/admin/razorpay-payments/automation').set(as(adminToken)).send({ reason: 'Bad values', settings: { maxAmountPaise: -1 } });
    expect(bad.status).toBe(400);
    const good = await request(app).put('/admin/razorpay-payments/automation').set(as(adminToken)).send({ reason: 'Trying dry run first', settings: { enabled: true, dryRun: true } });
    expect(good.status).toBe(200);
    expect(good.body.data.enabledAt).toBeTruthy();
    expect(await prisma.razorpayPaymentAction.findFirstOrThrow({ where: { action: 'AUTOMATION_SETTINGS_CHANGED' }, orderBy: { createdAt: 'desc' } })).toMatchObject({ actorName: 'Ravi Admin', reason: 'Trying dry run first' });
  });
});

describe('retrying a secure payment', () => {
  /** A booking whose checkout already reached Razorpay, in whatever state it is given. */
  async function retryOf(attempts: any[], orderStatus = 'attempted') {
    const payment = gatewayPayment(10000, attempts[0] ?? {});
    const booking = await serviceBooking(payment, { settled: false, status: 'PENDING' });
    (razorpay.orders.fetch as jest.Mock).mockResolvedValue({ id: payment.order_id, amount: 10000, currency: 'INR', status: orderStatus });
    (razorpay.orders.fetchPayments as jest.Mock).mockResolvedValue({ items: attempts.length ? [{ ...payment }] : [] });
    return { payment, booking, retry: () => PaymentsService.createOrder(booking.id, 'SERVICE', patientUserId) };
  }

  test('a captured payment marks the booking paid and returns no checkout to open', async () => {
    const { payment, booking, retry } = await retryOf([{ status: 'captured' }], 'paid');
    const result: any = await retry();
    expect(result).toEqual({ alreadyPaid: true, paid: true, bookingId: booking.id });
    expect(result.id).toBeUndefined();
    expect(result.keyId).toBeUndefined();
    expect(razorpay.orders.create).not.toHaveBeenCalled();
    expect(await prisma.serviceBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({ isPaid: true, paymentStatus: 'PAID', razorpayPaymentId: payment.id });
    expect(gateway.refundCalls).toBe(0);
  });

  test('asking again after that is harmless', async () => {
    const { payment, booking, retry } = await retryOf([{ status: 'captured' }], 'paid');
    await retry();
    await expect(retry()).rejects.toThrow('already paid');
    expect(await prisma.serviceBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({ razorpayPaymentId: payment.id });
  });

  test('a capture that cannot settle still refuses to reopen checkout', async () => {
    const { booking, retry } = await retryOf([{ status: 'captured', amount: 5000 }], 'paid');
    await prisma.bookingPaymentSplit.updateMany({ where: { bookingId: booking.id }, data: { amount: 100 } });
    await expect(retry()).rejects.toThrow('do not pay again');
    expect(razorpay.orders.create).not.toHaveBeenCalled();
    expect(await prisma.serviceBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({ isPaid: false });
  });

  test('a payment still authorized blocks a second one', async () => {
    const { retry } = await retryOf([{ status: 'authorized' }]);
    await expect(retry()).rejects.toThrow('still being processed');
  });

  test('a refunded payment cannot be paid again on the same booking', async () => {
    const { retry } = await retryOf([{ status: 'refunded' }], 'paid');
    await expect(retry()).rejects.toThrow('refunded');
  });

  test('when Razorpay cannot be asked, checkout stays closed', async () => {
    const { retry } = await retryOf([]);
    (razorpay.orders.fetchPayments as jest.Mock).mockRejectedValue({ statusCode: 500, error: { description: 'Gateway down' } });
    await expect(retry()).rejects.toThrow('could not check');
    expect(razorpay.orders.create).not.toHaveBeenCalled();
  });

  test('only failed attempts: the same order reopens, and no new order is made', async () => {
    const { payment, retry } = await retryOf([{ status: 'failed' }]);
    const result: any = await retry();
    expect(result.id).toBe(payment.order_id);
    expect(result.keyId).toBeTruthy();
    expect(razorpay.orders.create).not.toHaveBeenCalled();
  });

  test('nothing attempted yet: the same order reopens', async () => {
    const { payment, retry } = await retryOf([]);
    expect(((await retry()) as any).id).toBe(payment.order_id);
  });
});

describe('access', () => {
  const routes: ['get' | 'post' | 'put', string][] = [['get', '/'], ['get', '/stats'], ['get', '/refunds'], ['post', '/sync'], ['get', '/automation'], ['put', '/automation'], ['post', '/pay_abc/refunds']];

  test.each(routes)('%s %s refuses a patient and an anonymous caller', async (method, path) => {
    const url = `/admin/razorpay-payments${path}`;
    expect((await (request(app) as any)[method](url).set(as(patientToken)).send({})).status).toBe(403);
    expect((await (request(app) as any)[method](url).send({})).status).toBe(401);
  });

  test('a patient cannot refund, even their own payment', async () => {
    const payment = gatewayPayment(10000);
    await serviceBooking(payment);
    await ledger(payment);
    const res = await request(app).post(`/admin/razorpay-payments/${payment.id}/refunds`).set(as(patientToken)).send(refundBody({ full: true, acknowledgeRisk: true }));
    expect(res.status).toBe(403);
    expect(gateway.refundCalls).toBe(0);
    expect(patientUserId).toBeTruthy();
  });

  test('a refund needs a reason and a well-formed request', async () => {
    const payment = gatewayPayment(10000);
    await ledger(payment);
    expect((await admin().post(`/${payment.id}/refunds`, { full: true, idempotencyKey: crypto.randomUUID() })).status).toBe(400);
    expect((await admin().post(`/${payment.id}/refunds`, { full: true, reason: 'no', idempotencyKey: crypto.randomUUID() })).status).toBe(400);
    expect((await admin().post(`/${payment.id}/refunds`, refundBody({ idempotencyKey: 'not-a-uuid', full: true }))).status).toBe(400);
    expect((await admin().post(`/${payment.id}/refunds`, refundBody({ full: true, amountPaise: 100 }))).status).toBe(400);
    expect((await admin().post(`/${payment.id}/refunds`, refundBody({ amountPaise: 12.5 }))).status).toBe(400);
    expect(gateway.refundCalls).toBe(0);
  });

  test('refunds are refused when the keys do not match the configured mode', async () => {
    const payment = gatewayPayment(10000);
    await ledger(payment);
    const key = (config as any).RAZORPAY_KEY_ID;
    (config as any).RAZORPAY_KEY_ID = 'rzp_live_wrong';
    try {
      const res = await admin().post(`/${payment.id}/refunds`, refundBody({ full: true }));
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('do not match');
      expect(gateway.refundCalls).toBe(0);
    } finally { (config as any).RAZORPAY_KEY_ID = key; }
  });
});
