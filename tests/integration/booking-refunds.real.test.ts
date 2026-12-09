import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../../src/utils/razorpay', () => ({ razorpay: { payments: { fetch: jest.fn() }, refunds: { fetch: jest.fn() } } }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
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
import { BookingRefundService } from '../../src/modules/payments/booking-refund.service';
import { BookingPaymentService } from '../../src/modules/bookings/booking-payment.service';
import { PaymentsService } from '../../src/modules/payments/payments.service';
import { PaymentsController } from '../../src/modules/payments/payments.controller';
import { BookingsService } from '../../src/modules/bookings/bookings.service';
import { NursingService } from '../../src/modules/nursing/nursing.service';
import { DoctorService } from '../../src/modules/doctor/doctor.service';
import { authenticate } from '../../src/middleware/auth.middleware';
import { PatientWalletService } from '../../src/modules/patientWallet/patient-wallet.service';

const app = express();
app.use(express.json({ verify: (req: any, _res, buffer) => { req.rawBody = buffer.toString(); } }));
app.post('/payments/webhook', PaymentsController.webhook);
app.patch('/bookings/:id/cancel', authenticate, async (req, res, next) => {
  try { res.json(await BookingsService.updateStatus(req.user!.id, req.user!.role, req.params.id, 'CANCELLED', 'Integration cancellation')); }
  catch (error) { next(error); }
});
app.get('/bookings/:bookingId/payment', authenticate, PaymentsController.getPaymentStatus);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode ?? 500).json({ message: error.message }));

let userId: string, patientId: string;
const gateway = new Map<string, any>();
const payments = new Map<string, any>();
const refund = (r: any, status = 'processed') => ({ id: `rfnd_${r.id}`, payment_id: r.paymentId,
  amount: r.amountPaise, currency: 'INR', status, notes: { docnityRefundId: r.id } });
async function booking(wallet: number, online: number, paid = true) {
  const id = crypto.randomUUID();
  const paymentId = `pay_${id}`, orderId = `order_${id}`;
  payments.set(paymentId, { id: paymentId, order_id: orderId, status: 'captured', currency: 'INR', amount: online * 100 });
  return prisma.serviceBooking.create({ data: { id, patientId, serviceType: 'NURSE_VISIT', status: 'PENDING',
    scheduledAt: new Date(), startLocationLat: 0, startLocationLng: 0, amount: wallet + online,
    walletAmount: wallet, paymentMethod: online ? 'ONLINE' : 'WALLET', paymentStatus: paid ? 'PAID' : 'UNPAID',
    isPaid: paid, razorpayOrderId: online ? orderId : null, razorpayPaymentId: online && paid ? paymentId : null,
    paymentSplits: { create: [ ...(wallet ? [{ method: 'WALLET' as const, amount: wallet, status: 'PAID' as const }] : []),
      ...(online ? [{ method: 'ONLINE' as const, amount: online, status: paid ? 'PAID' as const : 'PENDING' as const, reference: paid ? paymentId : null }] : []) ] },
  } });
}
async function cancel(id: string) {
  await prisma.$transaction(async tx => {
    await tx.serviceBooking.update({ where: { id }, data: { status: 'CANCELLED' } });
    await BookingRefundService.enqueue(tx, id, 'Patient cancelled');
  });
}
async function row(id: string, method = 'ONLINE') {
  return prisma.bookingRefund.findFirstOrThrow({ where: { bookingId: id, method: method as any } });
}
async function due(id: string) { await prisma.bookingRefund.update({ where: { id }, data: { nextAttemptAt: new Date(0) } }); }
beforeAll(async () => {
  const database = new URL(process.env.DATABASE_URL!);
  if (process.env.REFUNDS_REAL_DB !== '1' || database.hostname !== '127.0.0.1' || database.port !== process.env.REFUND_TEST_PORT || !database.pathname.startsWith('/docnity_refunds_test_')) throw Error('Isolated database required');
  const user = await prisma.user.create({ data: { name: 'Refund integration patient', phone: `+91${Date.now()}`, role: 'PATIENT', patientProfile: { create: {} } }, include: { patientProfile: true } });
  userId = user.id; patientId = user.patientProfile!.id;
});
beforeEach(() => {
  (config as any).BOOKING_AUTO_REFUNDS_ENABLED = true;
  (razorpay.payments.fetch as jest.Mock).mockImplementation(async id => payments.get(id));
  (razorpay.refunds.fetch as jest.Mock).mockImplementation(async id => gateway.get(id));
  (axios.post as jest.Mock).mockImplementation(async (_url, body, options) => {
    const existing = gateway.get(`key_${options.headers['X-Refund-Idempotency']}`);
    const entity = existing ?? { id: `rfnd_${crypto.randomUUID()}`, payment_id: payments.get([...payments.keys()].find(k => _url.includes(k))!)?.id,
      amount: body.amount, currency: 'INR', status: 'processed', notes: body.notes };
    gateway.set(entity.id, entity); gateway.set(`key_${options.headers['X-Refund-Idempotency']}`, entity);
    return { data: entity };
  });
});
afterAll(async () => { await prisma.$disconnect(); });

test('split refund returns exact paise to each source and duplicate cancellation credits once', async () => {
  const b = await booking(123.45, 456.78); await cancel(b.id);
  await Promise.all([BookingRefundService.drain(b.id), BookingRefundService.drain(b.id)]);
  await BookingPaymentService.refundOnCancellation({ bookingId: b.id });
  const rows = await BookingRefundService.summary(b.id);
  expect(rows.map(r => [r.method, r.amount, r.status])).toEqual(expect.arrayContaining([['WALLET', 123.45, 'PROCESSED'], ['ONLINE', 456.78, 'PROCESSED']]));
  const wallet = await prisma.patientWallet.findUniqueOrThrow({ where: { userId } });
  expect(Number(wallet.refundBalance)).toBe(123.45);
  expect(await prisma.patientWalletTransaction.count({ where: { bookingId: b.id, isCredit: true } })).toBe(1);
  expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id: b.id } })).paymentStatus).toBe('REFUNDED');
});
test('wallet-only booking never calls Razorpay', async () => {
  const b = await booking(22.22, 0); await cancel(b.id); await BookingRefundService.drain(b.id);
  expect(axios.post).not.toHaveBeenCalled(); expect((await row(b.id, 'WALLET')).status).toBe('PROCESSED');
});
test('online-only booking never credits wallet; pending gateway refund is not marked refunded', async () => {
  const b = await booking(0, 91.23); await cancel(b.id); const r = await row(b.id);
  gateway.set(`rfnd_${r.id}`, refund(r, 'pending'));
  (axios.post as jest.Mock).mockResolvedValueOnce({ data: refund(r, 'pending') });
  await BookingRefundService.drain(b.id);
  expect((await row(b.id)).status).toBe('SUBMITTED');
  expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id: b.id } })).paymentStatus).toBe('PAID');
  expect(await prisma.patientWalletTransaction.count({ where: { bookingId: b.id } })).toBe(0);
  gateway.set(`rfnd_${r.id}`, refund(r));
  await BookingRefundService.reconcileGateway(refund(r));
  await BookingRefundService.reconcileGateway(refund(r, 'pending'));
  expect((await row(b.id)).status).toBe('PROCESSED');
});
test('timeout after gateway acceptance retries with same key/body and creates one refund', async () => {
  const b = await booking(0, 10); await cancel(b.id); const r = await row(b.id);
  const accepted = refund(r);
  (axios.post as jest.Mock).mockImplementationOnce(async (_u, _body, options) => {
    gateway.set(`key_${options.headers['X-Refund-Idempotency']}`, accepted); throw Error('Network timeout after accepted');
  });
  await BookingRefundService.drain(b.id); expect((await row(b.id)).status).toBe('RETRY');
  const first = (axios.post as jest.Mock).mock.calls[0]; await due(r.id); await BookingRefundService.drain(b.id);
  const second = (axios.post as jest.Mock).mock.calls[1];
  expect(second[1]).toEqual(first[1]); expect(second[2].headers).toEqual(first[2].headers);
  expect((await row(b.id)).gatewayRefundId).toBe(accepted.id);
});
test('expired worker lease resumes after restart; active lease blocks another worker', async () => {
  const b = await booking(0, 11); await cancel(b.id); const r = await row(b.id);
  await prisma.bookingRefund.update({ where: { id: r.id }, data: { leaseUntil: new Date(Date.now() + 60_000), leaseToken: 'dead-worker' } });
  await BookingRefundService.drain(b.id); expect(axios.post).not.toHaveBeenCalled();
  await prisma.bookingRefund.update({ where: { id: r.id }, data: { leaseUntil: new Date(0) } });
  await BookingRefundService.drain(b.id); expect((await row(b.id)).status).toBe('PROCESSED');
});
test('permanent gateway failure remains reviewable and does not falsely mark payment refunded', async () => {
  const b = await booking(0, 12); await cancel(b.id);
  (axios.post as jest.Mock).mockRejectedValueOnce({ response: { status: 400, data: { error: { description: 'Refund not permitted' } } } });
  await BookingRefundService.drain(b.id);
  expect((await row(b.id)).status).toBe('REVIEW');
  expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id: b.id } })).paymentStatus).toBe('PAID');
});
test('late capture on cancelled unpaid booking refunds online portion without resurrecting booking', async () => {
  const b = await booking(15, 25, false); await cancel(b.id); await BookingRefundService.drain(b.id);
  const payment = payments.get(`pay_${b.id}`);
  await BookingRefundService.enqueueLateCapture(b.id, payment); await BookingRefundService.drain(b.id);
  await BookingRefundService.enqueueLateCapture(b.id, payment); await BookingRefundService.drain(b.id);
  expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('CANCELLED');
  expect(await prisma.bookingRefund.count({ where: { bookingId: b.id, method: 'ONLINE' } })).toBe(1);
  expect((await row(b.id)).status).toBe('PROCESSED');
});
test('refund webhook rejects forged signature and reconciles a signed processed event', async () => {
  const b = await booking(0, 13); await cancel(b.id); const r = await row(b.id);
  const entity = refund(r); gateway.set(entity.id, entity);
  const event = { event: 'refund.processed', payload: { refund: { entity } } }; const body = JSON.stringify(event);
  await expect(PaymentsService.handleWebhook(event, '00', body)).rejects.toThrow('Invalid signature');
  const signature = crypto.createHmac('sha256', 'isolated-webhook').update(body).digest('hex');
  await PaymentsService.handleWebhook(event, signature, body);
  expect((await row(b.id)).status).toBe('PROCESSED');
});
test('cancellation rollback leaves neither cancellation nor refund intent', async () => {
  const b = await booking(0, 14);
  await expect(prisma.$transaction(async tx => {
    await tx.serviceBooking.update({ where: { id: b.id }, data: { status: 'CANCELLED' } });
    await BookingRefundService.enqueue(tx, b.id); throw Error('rollback');
  })).rejects.toThrow('rollback');
  expect(await prisma.bookingRefund.count({ where: { bookingId: b.id } })).toBe(0);
  expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('PENDING');
});
test('mode gate queues online refunds without making requests', async () => {
  const b = await booking(0, 15); await cancel(b.id);
  (config as any).BOOKING_AUTO_REFUNDS_ENABLED = false;
  await BookingRefundService.drain(b.id); expect(axios.post).not.toHaveBeenCalled();
  expect((await row(b.id)).status).toBe('QUEUED');
});
test('authenticated cancellation API persists and processes refunds; payment status exposes exact destinations', async () => {
  const b = await booking(31, 69);
  const token = jwt.sign({ userId }, config.JWT_SECRET);
  const cancelled = await request(app).patch(`/bookings/${b.id}/cancel`).set('Authorization', `Bearer ${token}`);
  expect(cancelled.status).toBe(200);
  const status = await request(app).get(`/bookings/${b.id}/payment`).set('Authorization', `Bearer ${token}`);
  expect(status.status).toBe(200);
  expect(status.body.data.refunds).toEqual(expect.arrayContaining([
    expect.objectContaining({ method: 'ONLINE', amount: 69, destination: 'ORIGINAL_PAYMENT_SOURCE', status: 'PROCESSED' }),
    expect.objectContaining({ method: 'WALLET', amount: 31, destination: 'DOCNITY_WALLET', status: 'PROCESSED' }),
  ]));
});
test('another patient cannot cancel a booking or read its refund information', async () => {
  const b = await booking(0, 19);
  const user = await prisma.user.create({ data: { name: 'Other patient', phone: `+91${crypto.randomUUID()}`, role: 'PATIENT', patientProfile: { create: {} } } });
  const token = jwt.sign({ userId: user.id }, config.JWT_SECRET);
  expect((await request(app).patch(`/bookings/${b.id}/cancel`).set('Authorization', `Bearer ${token}`)).status).toBe(403);
  expect((await request(app).get(`/bookings/${b.id}/payment`).set('Authorization', `Bearer ${token}`)).status).toBe(403);
  expect(await prisma.bookingRefund.count({ where: { bookingId: b.id } })).toBe(0);
});
test('nursing cancellation commits original request, companion and refund together', async () => {
  const b = await booking(25, 75);
  const service = await prisma.nursingService.create({ data: { name: 'Refund integration nursing' } });
  await prisma.nursingRequest.create({ data: { id: b.id, patientId, nursingServiceId: service.id,
    patientDetails: '{}', address: '{}', scheduledAt: new Date(), estimatedPrice: 100, isPaid: true, paymentStatus: 'PAID' } });
  await NursingService.cancelRequest(b.id, patientId, 'Patient cancellation');
  expect((await prisma.nursingRequest.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('CANCELLED');
  expect((await prisma.nursingRequest.findUniqueOrThrow({ where: { id: b.id } })).paymentStatus).toBe('REFUNDED');
  expect(await prisma.bookingRefund.count({ where: { bookingId: b.id, status: 'PROCESSED' } })).toBe(2);
});
test('doctor-only legacy booking with no generic companion is refunded online', async () => {
  const id = crypto.randomUUID(), paymentId = `pay_${id}`, orderId = `order_${id}`;
  payments.set(paymentId, { id: paymentId, order_id: orderId, status: 'captured', currency: 'INR', amount: 4567 });
  await prisma.doctorBooking.create({ data: { id, patientId, consultationType: 'VIDEO', bookingMode: 'SPECIALITY', patientDetails: '{}',
    scheduledAt: new Date(), amount: 45.67, isPaid: true, paymentStatus: 'PAID', paymentMethod: 'ONLINE', razorpayPaymentId: paymentId, razorpayOrderId: orderId } });
  await DoctorService.cancelBooking(id, userId, 'PATIENT', 'Patient cancellation');
  expect((await row(id)).status).toBe('PROCESSED');
  expect((await prisma.doctorBooking.findUniqueOrThrow({ where: { id } })).paymentStatus).toBe('REFUNDED');
});
test('captured webhook after cancellation is acknowledged, refunded and remains idempotent', async () => {
  const b = await booking(0, 21, false); await cancel(b.id);
  const payment = { ...payments.get(`pay_${b.id}`), notes: { bookingType: 'SERVICE' } };
  const event = { event: 'payment.captured', payload: { payment: { entity: payment } } };
  const body = JSON.stringify(event);
  const signature = crypto.createHmac('sha256', 'isolated-webhook').update(body).digest('hex');
  expect((await request(app).post('/payments/webhook').set('Content-Type', 'application/json').set('x-razorpay-signature', signature).send(body)).status).toBe(200);
  expect((await row(b.id)).status).toBe('PROCESSED');
  payments.set(payment.id, { ...payment, status: 'refunded' });
  expect((await request(app).post('/payments/webhook').set('Content-Type', 'application/json').set('x-razorpay-signature', signature).send(body)).status).toBe(200);
  expect(await prisma.bookingRefund.count({ where: { bookingId: b.id } })).toBe(1);
});
test('different portions completing concurrently leave the aggregate refunded', async () => {
  const b = await booking(33.33, 66.67); await cancel(b.id);
  const rows = await prisma.bookingRefund.findMany({ where: { bookingId: b.id } });
  await Promise.all(rows.map(r => BookingRefundService.process(r)));
  expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id: b.id } })).paymentStatus).toBe('REFUNDED');
});
test('wrong payment amount never sends an online refund', async () => {
  const b = await booking(0, 20); await cancel(b.id);
  payments.set(`pay_${b.id}`, { ...payments.get(`pay_${b.id}`), amount: 2001 });
  await BookingRefundService.drain(b.id);
  expect(axios.post).not.toHaveBeenCalled();
  expect((await row(b.id)).status).not.toBe('PROCESSED');
});
test('a failed refund entity requires review and does not get a new automatic refund', async () => {
  const b = await booking(0, 22); await cancel(b.id); const r = await row(b.id);
  const entity = refund(r, 'failed'); gateway.set(entity.id, entity);
  (axios.post as jest.Mock).mockResolvedValueOnce({ data: entity });
  await BookingRefundService.drain(b.id); await due(r.id); await BookingRefundService.drain(b.id);
  expect((await row(b.id)).status).toBe('REVIEW'); expect(axios.post).toHaveBeenCalledTimes(1);
});
test('pending online portion is closed while only the collected wallet portion is returned', async () => {
  const b = await booking(13.37, 86.63, false); await cancel(b.id); await BookingRefundService.drain(b.id);
  expect(await prisma.bookingRefund.count({ where: { bookingId: b.id } })).toBe(1);
  expect((await row(b.id, 'WALLET')).amountPaise).toBe(1337);
  expect(axios.post).not.toHaveBeenCalled();
});
test('wallet credit and completion roll back together, then retry credits exactly once', async () => {
  const b = await booking(10.11, 0); await cancel(b.id); const r = await row(b.id, 'WALLET');
  const original = PatientWalletService.credit.bind(PatientWalletService);
  const spy = jest.spyOn(PatientWalletService, 'credit').mockImplementationOnce(async (...args) => {
    await original(...args); throw Error('Simulated failure after credit before commit');
  });
  try { await BookingRefundService.drain(b.id); } finally { spy.mockRestore(); }
  expect((await row(b.id, 'WALLET')).status).toBe('RETRY');
  expect(await prisma.patientWalletTransaction.count({ where: { bookingId: b.id } })).toBe(0);
  await due(r.id); await BookingRefundService.drain(b.id);
  expect((await row(b.id, 'WALLET')).status).toBe('PROCESSED');
  expect(await prisma.patientWalletTransaction.count({ where: { bookingId: b.id } })).toBe(1);
});
