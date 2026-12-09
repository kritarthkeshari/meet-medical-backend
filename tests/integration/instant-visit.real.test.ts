import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// Only the outside world is stubbed: the payment gateway, push delivery, the
// socket server and the admin/CRM side channels. Everything that decides money
// or dispatch — routes, validation, auth, pricing, Prisma, Postgres — is real.
const mockEmits: { room: string; event: string; payload: any }[] = [];
jest.mock('../../src/config/socket', () => ({
  getIO: () => ({ to: (room: string) => ({ emit: (event: string, payload: any) => mockEmits.push({ room, event, payload }) }) }),
}));
jest.mock('../../src/utils/razorpay', () => ({ razorpay: {
  orders: { create: jest.fn(), fetch: jest.fn() }, payments: { fetch: jest.fn() }, refunds: { fetch: jest.fn() },
} }));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('../../src/modules/crm/lead-capture.service', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('../../src/utils/push-notification', () => ({ PushNotificationService: {
  sendToUser: jest.fn(async () => ({})), sendBookingToUser: jest.fn(async () => ({})),
} }));
jest.mock('../../src/utils/patient-service-notify', () => ({ notifyPatientServiceUpdate: jest.fn() }));
jest.mock('../../src/utils/redis', () => ({ __esModule: true, default: { on: jest.fn(), get: jest.fn(), set: jest.fn(), incr: jest.fn() }, isRedisReady: () => false }));
jest.mock('../../src/modules/settings/settings.service', () => ({ SettingsService: { getPaymentConfig: jest.fn(async () => ({})) } }));
jest.mock('../../src/modules/uploads/uploads.service', () => ({ UploadsService: {} }));
// Registration completeness has its own suite; here a doctor is complete once approved.
jest.mock('../../src/modules/providers/provider-profile-policy', () => ({
  ...jest.requireActual('../../src/modules/providers/provider-profile-policy'),
  assertProviderProfileComplete: (p: { verificationStatus: string }) => {
    if (p.verificationStatus !== 'APPROVED') throw Object.assign(new Error('not approved'), { statusCode: 403 });
  },
}));
jest.mock('../../src/utils/booking-broadcast.util', () => {
  const actual = jest.requireActual('../../src/utils/booking-broadcast.util');
  return { ...actual, broadcastNewBooking: jest.fn(actual.broadcastNewBooking) };
});

import prisma from '../../src/utils/prisma';
import config from '../../src/config';
import { razorpay } from '../../src/utils/razorpay';
import { authenticate, restrictTo } from '../../src/middleware/auth.middleware';
import { errorHandler } from '../../src/middleware/error.middleware';
import { PaymentsController } from '../../src/modules/payments/payments.controller';
import { BookingsController } from '../../src/modules/bookings/bookings.controller';
import { PartnerDoctorService } from '../../src/modules/partner/doctor/partner-doctor.service';
import { BookingsService } from '../../src/modules/bookings/bookings.service';
import { broadcastNewBooking } from '../../src/utils/booking-broadcast.util';
import { releaseBooking, syncBookingStatus } from '../../src/utils/booking-sync.util';
import { adminInstantVisitRoutes, doctorInstantVisitRoutes, patientInstantVisitRoutes } from '../../src/modules/instant-visit/instant-visit.routes';
import { Role } from '@prisma/client';

const app = express();
app.use(express.json());
app.use('/instant-visits', patientInstantVisitRoutes);
app.use('/doctor/instant-visits', doctorInstantVisitRoutes);
app.use('/admin/instant-visits', adminInstantVisitRoutes);
app.post('/payments/create-order', authenticate, PaymentsController.createOrder);
app.post('/payments/verify', authenticate, PaymentsController.verifyPayment);
app.post('/bookings/:id/accept', authenticate, restrictTo(Role.STAFF), BookingsController.acceptBooking);
app.use(errorHandler);

// Bhubaneswar, roughly: the zone centre and points at known distances from it.
const CENTRE = { lat: 20.2961, lng: 85.8245 };
const NEAR = { lat: 20.3051, lng: 85.8245 };  // ~1 km north
const FAR_DOCTOR = { lat: 20.3861, lng: 85.8245 }; // ~10 km north
const OUTSIDE = { lat: 28.6139, lng: 77.2090 }; // Delhi

const token = (userId: string, role: string) => jwt.sign({ userId, phone: 'x', role }, config.JWT_SECRET);
let seq = 0;
const phone = () => `+9198${String(Date.now()).slice(-6)}${String(++seq).padStart(2, '0')}`;

interface Actor { userId: string; token: string }
interface Doctor extends Actor { staffId: string; doctorProfileId: string }
let admin: Actor, patient: Actor & { patientId: string }, otherPatient: Actor;
let zoneId: string;
const orders = new Map<string, any>();
const payments = new Map<string, any>();

async function makePatient(name: string) {
  const user = await prisma.user.create({ data: { name, phone: phone(), role: 'PATIENT', patientProfile: { create: {} } }, include: { patientProfile: true } });
  return { userId: user.id, token: token(user.id, 'PATIENT'), patientId: user.patientProfile!.id };
}

async function makeDoctor(name: string, at: { lat: number; lng: number }, opts: { online?: boolean; home?: boolean; approved?: boolean } = {}): Promise<Doctor> {
  const user = await prisma.user.create({ data: { name, phone: phone(), role: 'STAFF', status: 'ACTIVE',
    staffProfile: { create: { staffType: 'DOCTOR', verificationStatus: opts.approved === false ? 'PENDING' : 'APPROVED',
      isOnline: opts.online ?? true, isPublished: true, latitude: at.lat, longitude: at.lng,
      doctorProfile: { create: { consultationHome: opts.home ?? true } } } } },
  include: { staffProfile: { include: { doctorProfile: true } } } });
  return { userId: user.id, token: token(user.id, 'STAFF'), staffId: user.staffProfile!.id, doctorProfileId: user.staffProfile!.doctorProfile!.id };
}

function visitBody(over: Record<string, unknown> = {}) {
  return {
    lat: NEAR.lat, lng: NEAR.lng, address: 'Plot 12, Saheed Nagar, Bhubaneswar, 751007',
    symptoms: ['Fever', 'Body pain'], patientName: 'Asha Rout', patientPhone: '+919876543210',
    patientAge: 34, patientGender: 'female', concern: 'High fever since morning',
    expectedAmount: 649, paymentMethod: 'COD', idempotencyKey: `test-${crypto.randomUUID()}`,
    ...over,
  };
}

const book = (body: Record<string, unknown>, who: Actor = patient) =>
  request(app).post('/instant-visits').set('Authorization', `Bearer ${who.token}`).send(body);
const asAdmin = (method: 'get' | 'post' | 'patch' | 'delete', path: string) =>
  (request(app) as any)[method](`/admin/instant-visits${path}`).set('Authorization', `Bearer ${admin.token}`);
const asDoctor = (d: Actor, method: 'get' | 'post', path: string) =>
  (request(app) as any)[method](`/doctor/instant-visits${path}`).set('Authorization', `Bearer ${d.token}`);

function sign(orderId: string, paymentId: string) {
  return crypto.createHmac('sha256', config.RAZORPAY_KEY_SECRET!).update(`${orderId}|${paymentId}`).digest('hex');
}

beforeAll(async () => {
  const database = new URL(process.env.DATABASE_URL!);
  if (process.env.INSTANT_VISIT_REAL_DB !== '1' || database.hostname !== '127.0.0.1' ||
      !database.pathname.startsWith('/docnity_instant_test_')) throw Error('Isolated database required');

  const a = await prisma.user.create({ data: { name: 'Ops Admin', phone: phone(), role: 'ADMIN', status: 'ACTIVE' } });
  admin = { userId: a.id, token: token(a.id, 'ADMIN') };
  patient = await makePatient('Asha Rout');
  otherPatient = await makePatient('Someone Else');

  (razorpay.orders.create as jest.Mock).mockImplementation(async (opts: any) => {
    const order = { id: `order_${crypto.randomUUID().slice(0, 12)}`, amount: opts.amount, currency: 'INR', receipt: opts.receipt };
    orders.set(order.id, order);
    return order;
  });
  (razorpay.orders.fetch as jest.Mock).mockImplementation(async (id: string) => orders.get(id));
  (razorpay.payments.fetch as jest.Mock).mockImplementation(async (id: string) => payments.get(id));
});

afterAll(async () => { await prisma.$disconnect(); });

describe('admin pricing controls', () => {
  it('rejects non-admins', async () => {
    const res = await request(app).get('/admin/instant-visits/zones').set('Authorization', `Bearer ${patient.token}`);
    expect(res.status).toBe(403);
  });

  it('creates a zone from Location Management and enforces the price rules', async () => {
    const location = await prisma.location.create({ data: {
      name: 'Bhubaneswar Central', city: 'Bhubaneswar', centerLat: CENTRE.lat, centerLng: CENTRE.lng, radiusKm: 8 } });
    const base = { source: 'LOCATION', locationId: location.id, baseFee: 499, platformCommission: 130 };

    expect((await asAdmin('post', '/zones').send({ ...base, locationId: crypto.randomUUID() })).status).toBe(404);
    const strikeTooLow = await asAdmin('post', '/zones').send({ ...base, strikePrice: 499 });
    expect(strikeTooLow.status).toBe(400);
    expect(strikeTooLow.body.message).toMatch(/strike-through/);
    expect((await asAdmin('post', '/zones').send({ ...base, platformCommission: 500 })).status).toBe(400);

    const res = await asAdmin('post', '/zones').send({ ...base, strikePrice: 799 });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ source: 'LOCATION', name: 'Bhubaneswar Central', radiusKm: 8,
      baseFee: 499, strikePrice: 799, platformCommission: 130, doctorEarns: 369, isLive: true });
    zoneId = res.body.data.id;

    // One zone per location, and its area is managed in Location Management.
    expect((await asAdmin('post', '/zones').send(base)).status).toBe(409);
    expect((await asAdmin('patch', `/zones/${zoneId}`).send({ radiusKm: 20 })).status).toBe(400);
    const locations = (await asAdmin('get', '/locations')).body.data;
    expect(locations.find((l: any) => l.id === location.id).zoneId).toBe(zoneId);
  });

  it('can draw a new area and add it to Location Management at the same time', async () => {
    const res = await asAdmin('post', '/zones').send({ source: 'CUSTOM', name: 'Cuttack Old Town', city: 'Cuttack',
      centerLat: 20.4625, centerLng: 85.8830, radiusKm: 5, baseFee: 450, platformCommission: 100, saveToLocations: true, isActive: false });
    expect(res.status).toBe(201);
    expect(res.body.data.source).toBe('LOCATION');
    const saved = await prisma.location.findUniqueOrThrow({ where: { id: res.body.data.locationId } });
    expect(saved).toMatchObject({ name: 'Cuttack Old Town', city: 'Cuttack', radiusKm: 5 });

    const custom = await asAdmin('post', '/zones').send({ source: 'CUSTOM', name: 'Puri Beach', city: 'Puri',
      centerLat: 19.8, centerLng: 85.82, radiusKm: 4, baseFee: 450, platformCommission: 100, isActive: false });
    expect(custom.body.data).toMatchObject({ source: 'CUSTOM', locationId: null });
    expect((await asAdmin('patch', `/zones/${custom.body.data.id}`).send({ radiusKm: 6 })).body.data.radiusKm).toBe(6);
    // Unknown fields are refused rather than silently dropped.
    expect((await asAdmin('patch', `/zones/${custom.body.data.id}`).send({ doctorSharePercent: 80 })).status).toBe(400);
  });

  it('adds global and zone charges, refusing malformed ones', async () => {
    expect((await asAdmin('post', '/charges').send({ label: 'Half window', value: 50, startMinute: 600 })).status).toBe(400);
    expect((await asAdmin('post', '/charges').send({ label: 'Silly', chargeType: 'PERCENT', value: 500 })).status).toBe(400);
    expect((await asAdmin('post', '/charges').send({ zoneId: crypto.randomUUID(), label: 'Ghost zone', value: 10 })).status).toBe(404);

    // ₹100 convenience everywhere + 10% of base (₹49.90, quoted as ₹50) in this zone.
    expect((await asAdmin('post', '/charges').send({ label: 'Convenience fee', value: 100 })).status).toBe(201);
    expect((await asAdmin('post', '/charges').send({ zoneId, label: 'Priority dispatch', chargeType: 'PERCENT', value: 10 })).status).toBe(201);
    // Inactive charges must never be billed.
    expect((await asAdmin('post', '/charges').send({ label: 'Disabled promo fee', value: 999, isActive: false })).status).toBe(201);
  });

  it('quotes by location and refuses unserviced addresses', async () => {
    const out = await request(app).get('/instant-visits/quote').query(OUTSIDE).set('Authorization', `Bearer ${patient.token}`);
    expect(out.status).toBe(400);
    expect(out.body.message).toMatch(/not available/);

    const res = await request(app).get('/instant-visits/quote').query(NEAR).set('Authorization', `Bearer ${patient.token}`);
    expect(res.status).toBe(200);
    const q = res.body.data;
    expect(q.zone.id).toBe(zoneId);
    expect(q.baseFee).toBe(499);
    expect(q.charges.map((c: any) => c.amount).sort()).toEqual([100, 50]);
    expect(q.total).toBe(649);
    expect(q.strikeBaseFee).toBe(799);
    // The doctor earns base − commission; both extra charges are Docnity's.
    expect(q.doctorFee).toBe(369);
    expect(q.platformCommission).toBe(280);
  });

  it('answers availability for a picked location without signing in', async () => {
    const inside = await request(app).get('/instant-visits/availability').query(NEAR);
    expect(inside.status).toBe(200);
    expect(inside.body.data).toMatchObject({ available: true, zone: { name: 'Bhubaneswar Central' }, baseFee: 499, strikeBaseFee: 799, total: 649 });
    const outside = await request(app).get('/instant-visits/availability').query(OUTSIDE);
    expect(outside.status).toBe(200);
    expect(outside.body.data).toMatchObject({ available: false, message: expect.stringMatching(/not available/) });
    expect((await request(app).get('/instant-visits/availability').query({ lat: 200, lng: 0 })).status).toBe(400);
    // Only the public check is open; the quote still needs a patient.
    expect((await request(app).get('/instant-visits/quote').query(NEAR)).status).toBe(401);
  });

  it('follows its location: switched off or moved there means here too', async () => {
    const zone = await prisma.instantVisitZone.findUniqueOrThrow({ where: { id: zoneId } });
    await prisma.location.update({ where: { id: zone.locationId! }, data: { isActive: false } });
    const off = await request(app).get('/instant-visits/quote').query(NEAR).set('Authorization', `Bearer ${patient.token}`);
    expect(off.status).toBe(400);
    expect((await request(app).get('/instant-visits/availability').query(NEAR)).body.data.available).toBe(false);
    expect((await asAdmin('get', '/zones')).body.data.find((z: any) => z.id === zoneId).isLive).toBe(false);

    await prisma.location.update({ where: { id: zone.locationId! }, data: { isActive: true, radiusKm: 0.5 } });
    expect((await request(app).get('/instant-visits/quote').query(NEAR).set('Authorization', `Bearer ${patient.token}`)).status).toBe(400);
    await prisma.location.update({ where: { id: zone.locationId! }, data: { radiusKm: 8 } });
    expect((await request(app).get('/instant-visits/quote').query(NEAR).set('Authorization', `Bearer ${patient.token}`)).status).toBe(200);
  });

  it('quotes a zone directly, now or at another time of day', async () => {
    const now = await asAdmin('get', `/zones/${zoneId}/quote`);
    expect(now.status).toBe(200);
    expect(now.body.data).toMatchObject({ baseFee: 499, total: 649, doctorFee: 369, platformCommission: 280, commission: 130,
      zone: { id: zoneId, name: 'Bhubaneswar Central', isLive: true } });
    // A night-only charge shows up only when previewing a night time.
    const night = (await asAdmin('post', '/charges').send({ zoneId, label: 'Night visit', value: 200, startMinute: 22 * 60, endMinute: 6 * 60 })).body.data;
    const atNight = await asAdmin('get', `/zones/${zoneId}/quote`).query({ at: '2026-11-01T17:30:00.000Z' }); // 23:00 IST
    const atNoon = await asAdmin('get', `/zones/${zoneId}/quote`).query({ at: '2026-11-01T06:30:00.000Z' }); // 12:00 IST
    expect(atNight.body.data.total - atNoon.body.data.total).toBe(200);
    expect(atNight.body.data.doctorFee).toBe(atNoon.body.data.doctorFee); // extras never touch the doctor's share
    await asAdmin('delete', `/charges/${night.id}`).expect(200);
    expect((await asAdmin('get', `/zones/${zoneId}/quote`).query({ at: 'tomorrow' })).status).toBe(400);
    expect((await asAdmin('get', `/zones/${crypto.randomUUID()}/quote`)).status).toBe(400);
  });

  it('applies a fee change to new quotes immediately', async () => {
    await asAdmin('patch', `/zones/${zoneId}`).send({ baseFee: 500 }).expect(200);
    const q = (await request(app).get('/instant-visits/quote').query(NEAR).set('Authorization', `Bearer ${patient.token}`)).body.data;
    expect(q.total).toBe(650); // 500 + 100 + 50
  });
});

describe('patient booking', () => {
  it('refuses a booking at a stale price', async () => {
    const res = await book(visitBody({ expectedAmount: 649 }));
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/₹650/);
    expect(await prisma.instantVisit.count()).toBe(0);
  });

  it('refuses tampered payment shares and unsupported methods', async () => {
    const before = await prisma.serviceBooking.count();
    const short = await book(visitBody({ expectedAmount: 650, paymentMethod: undefined, payments: [{ method: 'ONLINE', amount: 1 }] }));
    expect(short.status).toBe(400);
    const qr = await book(visitBody({ expectedAmount: 650, paymentMethod: 'QR' }));
    expect(qr.status).toBe(400);
    const outside = await book(visitBody({ ...OUTSIDE, expectedAmount: 650 }));
    expect(outside.status).toBe(400);
    expect(await prisma.serviceBooking.count()).toBe(before);
  });

  it('books pay-on-visit straight into the admin queue, idempotently', async () => {
    const body = visitBody({ expectedAmount: 650 });
    const first = await book(body);
    expect(first.status).toBe(201);
    const again = await book(body);
    expect(again.status).toBe(201);
    expect(again.body.data.id).toBe(first.body.data.id);

    const v = first.body.data;
    expect(v.status).toBe('ADMIN_QUEUE');
    expect(v.price).toMatchObject({ listPrice: 650, amount: 650, onlineDue: 0 });
    expect(v.completionOtp).toBeNull(); // not revealed before a doctor is assigned

    const sb = await prisma.serviceBooking.findUniqueOrThrow({ where: { id: v.id } });
    const db = await prisma.doctorBooking.findUniqueOrThrow({ where: { id: v.id } });
    expect(sb).toMatchObject({ serviceType: 'DOCTOR_VISIT', status: 'PENDING', staffId: null, paymentMethod: 'COD', isPaid: false });
    expect(db).toMatchObject({ consultationType: 'HOME_VISIT', doctorId: null, status: 'PENDING' });
    expect(Number(db.doctorFee)).toBe(370);
    expect(Number(db.platformCommission)).toBe(280);
    expect(broadcastNewBooking).not.toHaveBeenCalled();
  });

  it('hides a visit from other patients', async () => {
    const [visit] = await prisma.instantVisit.findMany();
    const res = await request(app).get(`/instant-visits/${visit.id}`).set('Authorization', `Bearer ${otherPatient.token}`);
    expect(res.status).toBe(403);
    const cancel = await request(app).post(`/instant-visits/${visit.id}/cancel`).set('Authorization', `Bearer ${otherPatient.token}`).send({});
    expect(cancel.status).toBe(403);
  });
});

describe('secure online payment', () => {
  let visitId: string;
  let orderId: string;

  it('holds an unpaid online visit out of dispatch', async () => {
    const res = await book(visitBody({ expectedAmount: 650, paymentMethod: 'ONLINE' }));
    expect(res.status).toBe(201);
    visitId = res.body.data.id;
    expect(res.body.data.status).toBe('AWAITING_PAYMENT');
    expect(res.body.data.price.onlineDue).toBe(650);

    const queue = await asAdmin('get', '/');
    expect(queue.body.data.visits.map((v: any) => v.id)).not.toContain(visitId);
    const broadcast = await asAdmin('post', `/${visitId}/broadcast`).send({ radiusKm: 5 });
    expect(broadcast.status).toBe(409);
  });

  it('creates a gateway order for exactly the amount due, and only for the owner', async () => {
    const stranger = await request(app).post('/payments/create-order').set('Authorization', `Bearer ${otherPatient.token}`)
      .send({ bookingId: visitId, bookingType: 'SERVICE' });
    expect(stranger.status).toBe(403);

    const res = await request(app).post('/payments/create-order').set('Authorization', `Bearer ${patient.token}`)
      .send({ bookingId: visitId, bookingType: 'SERVICE' });
    expect(res.status).toBe(200);
    orderId = res.body.data?.id ?? res.body.id;
    expect(orders.get(orderId).amount).toBe(65000);
  });

  it('rejects a forged signature and an under-paid capture', async () => {
    const paymentId = 'pay_forged';
    payments.set(paymentId, { id: paymentId, order_id: orderId, status: 'captured', currency: 'INR', amount: 65000 });
    const forged = await request(app).post('/payments/verify').set('Authorization', `Bearer ${patient.token}`).send({
      bookingId: visitId, bookingType: 'SERVICE', razorpayOrderId: orderId, razorpayPaymentId: paymentId,
      signature: sign(orderId, 'pay_other'),
    });
    expect(forged.status).toBe(400);

    const cheap = 'pay_cheap';
    payments.set(cheap, { id: cheap, order_id: orderId, status: 'captured', currency: 'INR', amount: 100 });
    const underpaid = await request(app).post('/payments/verify').set('Authorization', `Bearer ${patient.token}`).send({
      bookingId: visitId, bookingType: 'SERVICE', razorpayOrderId: orderId, razorpayPaymentId: cheap, signature: sign(orderId, cheap),
    });
    expect(underpaid.status).toBe(400);
    expect((await prisma.instantVisit.findUniqueOrThrow({ where: { id: visitId } })).status).toBe('AWAITING_PAYMENT');
  });

  it('a verified capture moves the visit to the admin queue without auto-broadcasting', async () => {
    const paymentId = 'pay_good';
    payments.set(paymentId, { id: paymentId, order_id: orderId, status: 'captured', currency: 'INR', amount: 65000 });
    const res = await request(app).post('/payments/verify').set('Authorization', `Bearer ${patient.token}`).send({
      bookingId: visitId, bookingType: 'SERVICE', razorpayOrderId: orderId, razorpayPaymentId: paymentId, signature: sign(orderId, paymentId),
    });
    expect(res.status).toBe(200);
    const visit = await prisma.instantVisit.findUniqueOrThrow({ where: { id: visitId }, include: { booking: true } });
    expect(visit.status).toBe('ADMIN_QUEUE');
    expect(visit.booking.isPaid).toBe(true);
    expect((await prisma.doctorBooking.findUniqueOrThrow({ where: { id: visitId } })).isPaid).toBe(true);
    expect(mockEmits.filter((e) => e.payload?.bookingId === visitId)).toHaveLength(0);
    // A replayed verification is harmless.
    const replay = await request(app).post('/payments/verify').set('Authorization', `Bearer ${patient.token}`).send({
      bookingId: visitId, bookingType: 'SERVICE', razorpayOrderId: orderId, razorpayPaymentId: paymentId, signature: sign(orderId, paymentId),
    });
    expect(replay.status).toBe(200);
  });

  it('patient cancellation before dispatch refunds the online payment', async () => {
    const res = await request(app).post(`/instant-visits/${visitId}/cancel`).set('Authorization', `Bearer ${patient.token}`).send({ reason: 'Feeling better' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('CANCELLED');
    const refund = await prisma.bookingRefund.findFirst({ where: { bookingId: visitId, method: 'ONLINE' } });
    expect(refund?.amountPaise).toBe(65000);
    expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id: visitId } })).status).toBe('CANCELLED');
    expect((await request(app).post(`/instant-visits/${visitId}/cancel`).set('Authorization', `Bearer ${patient.token}`).send({})).status).toBe(409);
  });
});

describe('wallet and coupon checkout', () => {
  it('debits the wallet in the same transaction and prices the coupon on the server', async () => {
    await prisma.patientWallet.upsert({ where: { userId: patient.userId },
      create: { userId: patient.userId, cashBalance: 200 }, update: { cashBalance: 200 } });
    await prisma.coupon.create({ data: { code: 'INSTANT10', discountType: 'PERCENTAGE', discountValue: 10, maxDiscount: 100 } });

    // 650 - 10% = 585; 200 from wallet, 385 cash at the visit.
    const res = await book(visitBody({ expectedAmount: 650, couponCode: 'INSTANT10', paymentMethod: undefined,
      payments: [{ method: 'WALLET', amount: 200 }, { method: 'COD', amount: 385 }] }));
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('ADMIN_QUEUE');
    expect(res.body.data.price).toMatchObject({ listPrice: 650, discount: 65, amount: 585, walletPaid: 200 });
    const wallet = await prisma.patientWallet.findUniqueOrThrow({ where: { userId: patient.userId } });
    expect(Number(wallet.cashBalance)).toBe(0);
    const db = await prisma.doctorBooking.findUniqueOrThrow({ where: { id: res.body.data.id } });
    expect(Number(db.doctorFee)).toBe(370); // the doctor's share is not cut by Docnity's coupon

    // An overdrawn wallet leaves no booking behind.
    const before = await prisma.serviceBooking.count();
    const broke = await book(visitBody({ expectedAmount: 650, paymentMethod: undefined, payments: [{ method: 'WALLET', amount: 650 }] }));
    expect(broke.status).toBe(400);
    expect(await prisma.serviceBooking.count()).toBe(before);
  });
});

describe('admin dispatch: manual assignment', () => {
  let visitId: string;
  let doctor: Doctor;

  beforeAll(async () => {
    doctor = await makeDoctor('Dr Manual', NEAR);
    visitId = (await book(visitBody({ expectedAmount: 650 }), otherPatient)).body.data.id;
  });

  it('lists every listed doctor, near or far, nearest first, and searches them', async () => {
    const noHome = await makeDoctor('Dr Clinic Only', NEAR, { home: false });
    const farAway = await makeDoctor('Dr Faraway', OUTSIDE);
    const pending = await makeDoctor('Dr Unapproved', NEAR, { approved: false });
    const list = await asAdmin('get', `/${visitId}/doctors`);
    expect(list.status).toBe(200);
    const rows: any[] = list.body.data;
    const byId = new Map(rows.map((d) => [d.staffId, d]));
    expect(byId.get(doctor.staffId)).toMatchObject({ takesHomeVisits: true, isOnline: true });
    expect(byId.get(noHome.staffId)).toMatchObject({ takesHomeVisits: false });
    expect(byId.get(farAway.staffId).distanceKm).toBeGreaterThan(1000);
    expect(byId.has(pending.staffId)).toBe(false); // not approved: not listed
    const distances = rows.map((d) => d.distanceKm ?? Infinity);
    expect(distances).toEqual([...distances].sort((x, y) => x - y));

    const search = await asAdmin('get', `/${visitId}/doctors`).query({ q: 'faraway' });
    expect(search.body.data.map((d: any) => d.staffId)).toEqual([farAway.staffId]);
  });

  it('shows the full booking to admin', async () => {
    const res = await asAdmin('get', `/${visitId}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'ADMIN_QUEUE',
      patient: { name: 'Asha Rout', phone: '+919876543210', age: 34, gender: 'FEMALE' },
      symptoms: ['Fever', 'Body pain'],
      address: expect.stringContaining('Saheed Nagar'),
      price: { amount: 650, doctorFee: 370, platformCommission: 280 },
      payment: { isPaid: false, method: 'COD', splits: [{ method: 'COD', amount: 650, status: 'PENDING' }] },
      actions: { assign: true, broadcast: true, withdrawBroadcast: false, unassign: false, cancel: true },
    });
    expect(res.body.data.timeline[0].label).toBe('Request placed');
    expect((await request(app).get(`/admin/instant-visits/${visitId}`).set('Authorization', `Bearer ${patient.token}`)).status).toBe(403);
  });

  it('admin may assign a doctor who has home visits switched off', async () => {
    const other = (await book(visitBody({ expectedAmount: 650 }), otherPatient)).body.data.id;
    const clinicOnly = await makeDoctor('Dr Clinic Override', NEAR, { home: false });
    const res = await asAdmin('post', `/${other}/assign`).send({ staffId: clinicOnly.staffId });
    expect(res.status).toBe(200);
    // ...and can take it back off them before they set off.
    const back = await asAdmin('post', `/${other}/unassign`).send({ reason: 'Wrong doctor' });
    expect(back.status).toBe(200);
    expect(back.body.data).toMatchObject({ status: 'ADMIN_QUEUE', doctor: null, actions: { assign: true, unassign: false } });
    expect(await prisma.serviceBooking.findUniqueOrThrow({ where: { id: other } })).toMatchObject({ staffId: null, status: 'PENDING' });
    expect((await prisma.doctorBooking.findUniqueOrThrow({ where: { id: other } })).doctorId).toBeNull();
    expect((await asAdmin('post', `/${other}/unassign`).send({})).status).toBe(409);
    await asAdmin('post', `/${other}/cancel`).send({ reason: 'test cleanup' }).expect(200);
  });

  it('assigns, reveals the doctor and OTP to the patient, and blocks a second assignment', async () => {
    const res = await asAdmin('post', `/${visitId}/assign`).send({ staffId: doctor.staffId });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('ASSIGNED');
    const sb = await prisma.serviceBooking.findUniqueOrThrow({ where: { id: visitId } });
    expect(sb).toMatchObject({ staffId: doctor.staffId, status: 'ACCEPTED' });
    expect((await prisma.doctorBooking.findUniqueOrThrow({ where: { id: visitId } })).doctorId).toBe(doctor.doctorProfileId);

    const view = (await request(app).get(`/instant-visits/${visitId}`).set('Authorization', `Bearer ${otherPatient.token}`)).body.data;
    expect(view.doctor.name).toBe('Dr Manual');
    expect(view.completionOtp).toMatch(/^\d{4}$/);

    const other = await makeDoctor('Dr Late', NEAR);
    expect((await asAdmin('post', `/${visitId}/assign`).send({ staffId: other.staffId })).status).toBe(409);
  });

  it('the assigned doctor cannot drop it, but admin can reassign before the visit starts', async () => {
    await expect(PartnerDoctorService.updateBookingStatus(doctor.staffId, visitId, 'CANCELLED' as any)).rejects.toThrow(/cannot cancel/);

    const replacement = await makeDoctor('Dr Replacement', NEAR);
    expect((await asAdmin('post', `/${visitId}/reassign`).send({ staffId: doctor.staffId })).status).toBe(400);
    mockEmits.length = 0;
    const res = await asAdmin('post', `/${visitId}/reassign`).send({ staffId: replacement.staffId });
    expect(res.status).toBe(200);
    expect(res.body.data.doctor.name).toBe('Dr Replacement');
    expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id: visitId } })).staffId).toBe(replacement.staffId);
    expect((await prisma.doctorBooking.findUniqueOrThrow({ where: { id: visitId } })).doctorId).toBe(replacement.doctorProfileId);
    expect(mockEmits.some((e) => e.room === `staff_room_${doctor.userId}` && e.event === 'instant_visit:closed')).toBe(true);

    // Admin keeps full control while the doctor is on the way: the new doctor
    // starts from "accepted".
    await prisma.serviceBooking.update({ where: { id: visitId }, data: { status: 'ON_THE_WAY' } });
    const moved = await asAdmin('post', `/${visitId}/reassign`).send({ staffId: doctor.staffId });
    expect(moved.status).toBe(200);
    expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id: visitId } })).status).toBe('ACCEPTED');
    // Only a completed visit is out of reach.
    await prisma.serviceBooking.update({ where: { id: visitId }, data: { status: 'COMPLETED' } });
    expect((await asAdmin('post', `/${visitId}/reassign`).send({ staffId: replacement.staffId })).status).toBe(409);
    expect((await asAdmin('post', `/${visitId}/unassign`).send({})).status).toBe(409);
    expect((await asAdmin('post', `/${visitId}/cancel`).send({})).status).toBe(409);
    await prisma.serviceBooking.update({ where: { id: visitId }, data: { status: 'ACCEPTED' } });
  });

  it('a released booking goes back to the admin queue with a clean slate', async () => {
    await releaseBooking(visitId);
    const visit = await prisma.instantVisit.findUniqueOrThrow({ where: { id: visitId } });
    expect(visit.status).toBe('ADMIN_QUEUE');
    expect(visit.assignedStaffId).toBeNull();
    const sb = await prisma.serviceBooking.findUniqueOrThrow({ where: { id: visitId } });
    expect(sb).toMatchObject({ staffId: null, status: 'PENDING' });
  });

  it('a cancellation through the ordinary booking path closes the dispatch too', async () => {
    await syncBookingStatus(visitId, 'CANCELLED' as any);
    expect((await prisma.instantVisit.findUniqueOrThrow({ where: { id: visitId } })).status).toBe('CANCELLED');
  });
});

describe('admin dispatch: broadcast, first doctor wins', () => {
  let visitId: string;
  let nearA: Doctor, nearB: Doctor, nearC: Doctor, far: Doctor, offline: Doctor, unapproved: Doctor;

  beforeAll(async () => {
    nearA = await makeDoctor('Dr A', { lat: NEAR.lat + 0.005, lng: NEAR.lng });
    nearB = await makeDoctor('Dr B', { lat: NEAR.lat - 0.005, lng: NEAR.lng });
    nearC = await makeDoctor('Dr C', { lat: NEAR.lat, lng: NEAR.lng + 0.005 });
    far = await makeDoctor('Dr Far', FAR_DOCTOR);
    offline = await makeDoctor('Dr Offline', NEAR, { online: false });
    unapproved = await makeDoctor('Dr Pending', NEAR, { approved: false });
    visitId = (await book(visitBody({ expectedAmount: 650 }))).body.data.id;
    mockEmits.length = 0;
  });

  it('offers to every approved home-visit doctor inside the radius, online or offline', async () => {
    const res = await asAdmin('post', `/${visitId}/broadcast`).send({ radiusKm: 3 });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('BROADCASTING');
    expect(res.body.data.notified - res.body.data.online).toBeGreaterThanOrEqual(1); // the offline doctor

    const offered = new Set((await prisma.instantVisitOffer.findMany({ where: { visitId } })).map((o) => o.staffId));
    for (const d of [nearA, nearB, nearC, offline]) expect(offered.has(d.staffId)).toBe(true);
    for (const d of [far, unapproved]) expect(offered.has(d.staffId)).toBe(false);
    // Offline doctors are reached by push.
    const { PushNotificationService } = jest.requireMock('../../src/utils/push-notification');
    expect(PushNotificationService.sendToUser).toHaveBeenCalledWith(offline.userId, 'Instant home visit nearby', expect.any(String), expect.anything());

    const offer = mockEmits.find((e) => e.room === `staff_room_${nearA.userId}` && e.event === 'instant_visit:offer');
    expect(offer?.payload).toMatchObject({ visitId, amount: 650, doctorFee: 370 });
    // Before accepting, a doctor sees the request in full, like any pending
    // booking — but not the phone number, which opens only once accepted.
    expect(offer?.payload).toMatchObject({ patientName: 'Asha Rout', address: expect.stringContaining('Plot 12') });
    expect(JSON.stringify(offer?.payload)).not.toMatch(/9876543210/);

    const detail = await asDoctor(nearA, 'get', `/${visitId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({
      visitId, patientName: 'Asha Rout', patientAge: 34, symptoms: ['Fever', 'Body pain'],
      address: expect.stringContaining('Saheed Nagar'), amount: 650, paymentMethod: 'COD',
      arrivalWindowMinutes: { from: 60, to: 90 },
    });
    expect(detail.body.data.location.lat).toBeCloseTo(NEAR.lat, 4);
    expect(JSON.stringify(detail.body.data)).not.toMatch(/9876543210/);
    // Not offered: no detail.
    expect((await asDoctor(far, 'get', `/${visitId}`)).status).toBe(403);

    const list = await asDoctor(nearA, 'get', '/');
    expect(list.body.data.map((o: any) => o.visitId)).toContain(visitId);
    expect((await asDoctor(far, 'get', '/')).body.data).toHaveLength(0);
  });

  it('widening the radius reaches more doctors without re-notifying the first ones', async () => {
    mockEmits.length = 0;
    const res = await asAdmin('post', `/${visitId}/broadcast`).send({ radiusKm: 15 });
    expect(res.body.data.notified).toBeGreaterThanOrEqual(1);
    expect(mockEmits.some((e) => e.room === `staff_room_${far.userId}`)).toBe(true);
    expect(mockEmits.some((e) => e.room === `staff_room_${nearA.userId}`)).toBe(false);
  });

  it('doctors not offered the visit cannot take it by any route', async () => {
    const clinicOnly = await makeDoctor('Dr No Home Visits', NEAR, { home: false });
    expect((await asDoctor(clinicOnly, 'post', `/${visitId}/accept`)).status).toBe(403);
    expect((await asDoctor(unapproved, 'post', `/${visitId}/accept`)).status).toBe(403);
    const generic = await request(app).post(`/bookings/${visitId}/accept`).set('Authorization', `Bearer ${nearA.token}`);
    expect(generic.status).toBe(403);
    expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id: visitId } })).staffId).toBeNull();
  });

  it('admin can withdraw a broadcast and send it again', async () => {
    const extra = (await book(visitBody({ expectedAmount: 650 }), otherPatient)).body.data.id;
    await asAdmin('post', `/${extra}/broadcast`).send({ radiusKm: 3 }).expect(200);
    expect((await asDoctor(nearA, 'get', '/')).body.data.map((o: any) => o.visitId)).toContain(extra);
    mockEmits.length = 0;
    const res = await asAdmin('post', `/${extra}/withdraw-broadcast`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'ADMIN_QUEUE', dispatch: { offers: [] } });
    expect(mockEmits.some((e) => e.room === `staff_room_${nearA.userId}` && e.event === 'instant_visit:closed')).toBe(true);
    expect((await asDoctor(nearA, 'get', '/')).body.data.map((o: any) => o.visitId)).not.toContain(extra);
    expect((await asDoctor(nearA, 'post', `/${extra}/accept`)).status).toBe(403);
    expect((await asAdmin('post', `/${extra}/withdraw-broadcast`)).status).toBe(409);
    await asAdmin('post', `/${extra}/cancel`).send({ reason: 'test cleanup' }).expect(200);
  });

  it('a decline removes the card for that doctor only', async () => {
    expect((await asDoctor(nearC, 'post', `/${visitId}/decline`)).status).toBe(200);
    expect((await asDoctor(nearC, 'get', '/')).body.data).toHaveLength(0);
    expect((await asDoctor(nearC, 'post', `/${visitId}/accept`)).status).toBe(403);
  });

  it('simultaneous accepts and an admin assignment produce exactly one winner', async () => {
    mockEmits.length = 0;
    const rival = await makeDoctor('Dr Rival', NEAR);
    const attempts = await Promise.all([
      asDoctor(nearA, 'post', `/${visitId}/accept`),
      asDoctor(nearB, 'post', `/${visitId}/accept`),
      asDoctor(far, 'post', `/${visitId}/accept`),
      asAdmin('post', `/${visitId}/assign`).send({ staffId: rival.staffId }),
    ]);
    const statuses = attempts.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(3);

    const visit = await prisma.instantVisit.findUniqueOrThrow({ where: { id: visitId } });
    const sb = await prisma.serviceBooking.findUniqueOrThrow({ where: { id: visitId } });
    const db = await prisma.doctorBooking.findUniqueOrThrow({ where: { id: visitId } });
    expect(visit.status).toBe('ASSIGNED');
    expect(sb.staffId).toBe(visit.assignedStaffId);
    const winner = [nearA, nearB, far, rival].find((d) => d.staffId === visit.assignedStaffId)!;
    expect(db.doctorId).toBe(winner.doctorProfileId);

    // The card vanishes for every other doctor it was offered to.
    const losers = [nearA, nearB, far].filter((d) => d !== winner);
    for (const d of losers) {
      expect(mockEmits.some((e) => e.room === `staff_room_${d.userId}` && e.event === 'instant_visit:closed')).toBe(true);
      expect((await asDoctor(d, 'get', '/')).body.data).toHaveLength(0);
    }
    expect(mockEmits.some((e) => e.room === `staff_room_${winner.userId}` && e.event === 'instant_visit:closed')).toBe(false);
    // A taken request's details close for everyone else too.
    expect((await asDoctor(losers[0], 'get', `/${visitId}`)).status).toBe(409);
    expect((await request(app).post(`/instant-visits/${visitId}/cancel`).set('Authorization', `Bearer ${patient.token}`).send({})).status).toBe(409);
  });
});

describe('admin control after a doctor is assigned', () => {
  it('revokes the doctor and rebroadcasts in one step, leaving that doctor out', async () => {
    const id = (await book(visitBody({ expectedAmount: 650 }), otherPatient)).body.data.id;
    const first = await makeDoctor('Dr First', { lat: NEAR.lat + 0.004, lng: NEAR.lng });
    const nearby = await makeDoctor('Dr Nearby', { lat: NEAR.lat - 0.004, lng: NEAR.lng });
    await asAdmin('post', `/${id}/assign`).send({ staffId: first.staffId }).expect(200);
    await prisma.serviceBooking.update({ where: { id }, data: { status: 'ON_THE_WAY' } });
    expect((await asAdmin('get', `/${id}`)).body.data.actions).toMatchObject({ revokeAndBroadcast: true, unassign: true, reassign: true, cancel: true });

    mockEmits.length = 0;
    const res = await asAdmin('post', `/${id}/revoke-and-broadcast`).send({ radiusKm: 3, reason: 'Doctor stuck in traffic' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('BROADCASTING');
    const offered = new Set((await prisma.instantVisitOffer.findMany({ where: { visitId: id } })).map((o) => o.staffId));
    expect(offered.has(nearby.staffId)).toBe(true);
    expect(offered.has(first.staffId)).toBe(false);
    expect(mockEmits.some((e) => e.room === `staff_room_${first.userId}` && e.event === 'instant_visit:closed' && e.payload.reason === 'UNASSIGNED')).toBe(true);
    expect(await prisma.serviceBooking.findUniqueOrThrow({ where: { id } })).toMatchObject({ staffId: null, status: 'PENDING' });

    // The new doctor accepts as usual.
    expect((await asDoctor(nearby, 'post', `/${id}/accept`)).status).toBe(200);
    expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id } })).staffId).toBe(nearby.staffId);

    // ...and admin can still cancel it outright, telling that doctor.
    mockEmits.length = 0;
    const cancel = await asAdmin('post', `/${id}/cancel`).send({ reason: 'Patient unreachable' });
    expect(cancel.status).toBe(200);
    expect(cancel.body.data.status).toBe('CANCELLED');
    expect(mockEmits.some((e) => e.room === `staff_room_${nearby.userId}` && e.payload.reason === 'CANCELLED')).toBe(true);
    expect((await prisma.serviceBooking.findUniqueOrThrow({ where: { id } })).status).toBe('CANCELLED');
    expect((await prisma.doctorBooking.findUniqueOrThrow({ where: { id } })).status).toBe('CANCELLED');
  });
});

describe('assigning a doctor who is already on an instant visit', () => {
  it('warns admin, assigns only on confirmation, and the doctor must finish the first visit', async () => {
    const busy = await makeDoctor('Dr Busy', NEAR);
    const first = (await book(visitBody({ expectedAmount: 650 }), otherPatient)).body.data.id;
    await asAdmin('post', `/${first}/assign`).send({ staffId: busy.staffId }).expect(200);

    const second = (await book(visitBody({ expectedAmount: 650 }), otherPatient)).body.data.id;
    const listed = (await asAdmin('get', `/${second}/doctors`).query({ q: 'Dr Busy' })).body.data[0];
    expect(listed.activeInstant).toMatchObject({ visitId: first, reference: expect.stringMatching(/^\d{4,}$/), bookingStatus: 'ACCEPTED' });

    const refused = await asAdmin('post', `/${second}/assign`).send({ staffId: busy.staffId });
    expect(refused.status).toBe(409);
    expect(refused.body.errors).toMatchObject({ code: 'DOCTOR_BUSY', doctorName: 'Dr Busy', activeVisit: { visitId: first } });
    expect((await prisma.instantVisit.findUniqueOrThrow({ where: { id: second } })).status).toBe('ADMIN_QUEUE');

    const confirmed = await asAdmin('post', `/${second}/assign`).send({ staffId: busy.staffId, confirmBusy: true });
    expect(confirmed.status).toBe(200);

    // The first visit is under way: the second cannot start until it is done.
    await prisma.doctorBooking.update({ where: { id: first }, data: { status: 'ARRIVED' } });
    await prisma.serviceBooking.update({ where: { id: first }, data: { status: 'ARRIVED' } });
    await expect(PartnerDoctorService.startBooking(busy.staffId, second)).rejects.toThrow(/Finish your current visit/);

    // Reassigning onto a busy doctor warns the same way.
    const third = (await book(visitBody({ expectedAmount: 650 }), otherPatient)).body.data.id;
    const other = await makeDoctor('Dr Free', NEAR);
    await asAdmin('post', `/${third}/assign`).send({ staffId: other.staffId }).expect(200);
    const moved = await asAdmin('post', `/${third}/reassign`).send({ staffId: busy.staffId });
    expect(moved.status).toBe(409);
    expect(moved.body.errors.code).toBe('DOCTOR_BUSY');
    for (const id of [first, second, third]) await asAdmin('post', `/${id}/cancel`).send({ reason: 'test cleanup' }).expect(200);
  });
});

describe('instant tag on booking lists', () => {
  it('tags the visit for the doctor and the patient with a 60–90 minute window from assignment', async () => {
    const visit = await prisma.instantVisit.findFirstOrThrow({ where: { status: 'ASSIGNED', booking: { patientId: patient.patientId } } });
    const sinceMs = visit.assignedAt!.getTime();

    const doctorList = await PartnerDoctorService.getDoctorBookings(visit.assignedStaffId!, {});
    const row: any = doctorList.data.find((b: any) => b.id === visit.id);
    expect(row.instant).toMatchObject({ isInstant: true, status: 'ASSIGNED', windowMinutes: { from: 60, to: 90 } });
    expect(new Date(row.instant.arriveFrom).getTime() - sinceMs).toBe(60 * 60_000);
    expect(new Date(row.instant.arriveBy).getTime() - sinceMs).toBe(90 * 60_000);

    const details: any = await PartnerDoctorService.getBookingDetails(visit.assignedStaffId!, visit.id);
    expect(details.instant.isInstant).toBe(true);

    const mine: any[] = await BookingsService.getBookings(patient.userId, 'PATIENT' as any);
    expect(mine.find((b) => b.id === visit.id).instant.isInstant).toBe(true);
    const opened: any = await BookingsService.getBookingById(visit.id, patient.userId, 'PATIENT' as any);
    expect(opened.instant).toMatchObject({ isInstant: true, status: 'ASSIGNED' });
    // Ordinary bookings are left untagged.
    const ordinary = await prisma.serviceBooking.create({ data: { patientId: patient.patientId, serviceType: 'NURSE_VISIT',
      scheduledAt: new Date(), startLocationLat: 0, startLocationLng: 0, amount: 100 } });
    const again: any[] = await BookingsService.getBookings(patient.userId, 'PATIENT' as any);
    expect(again.find((b) => b.id === ordinary.id).instant).toBeNull();
    const openedOrdinary: any = await BookingsService.getBookingById(ordinary.id, patient.userId, 'PATIENT' as any);
    expect(openedOrdinary.instant).toBeNull();
  });
});

describe('queue search, filters and page limits', () => {
  it('filters on the server and caps the page size', async () => {
    const searcher = await makePatient('Bikram Unique');
    const mine = (await book(visitBody({ expectedAmount: 650, patientName: 'Zubin Qureshi', patientPhone: '+919811122233',
      address: 'Lane 7, Kharavela Nagar, Bhubaneswar' }), searcher)).body.data.id;
    const ids = async (query: Record<string, unknown>) =>
      (await asAdmin('get', '/').query(query)).body.data.visits.map((v: any) => v.id);

    expect(await ids({ q: 'zubin' })).toEqual([mine]);          // name in the booking, any case
    expect(await ids({ q: '9811122233' })).toEqual([mine]);     // phone
    expect(await ids({ q: 'kharavela' })).toEqual([mine]);      // address
    expect(await ids({ q: 'bikram' })).toEqual([mine]);         // account holder
    expect(await ids({ q: mine.slice(0, 8).toUpperCase() })).toEqual([mine]); // reference as shown
    expect(await ids({ q: 'nobody-like-this' })).toEqual([]);

    const inCounts = (await asAdmin('get', '/').query({ q: 'zubin' })).body.data.counts;
    expect(inCounts).toEqual({ ADMIN_QUEUE: 1 }); // counts follow the search

    expect(await ids({ q: 'zubin', payment: 'COD' })).toEqual([mine]);
    expect(await ids({ q: 'zubin', payment: 'PAID' })).toEqual([]);
    expect(await ids({ q: 'zubin', zoneId: crypto.randomUUID() })).toEqual([]);
    expect(await ids({ q: 'zubin', from: '2020-01-01T00:00:00+05:30', to: '2020-01-02T00:00:00+05:30' })).toEqual([]);
    expect(await ids({ q: 'zubin', from: '2020-01-01T00:00:00+05:30' })).toEqual([mine]);

    expect((await asAdmin('get', '/').query({ limit: 500 })).status).toBe(400);
    expect((await asAdmin('get', '/').query({ q: 'x' })).status).toBe(400);
    expect((await asAdmin('get', '/').query({ from: 'yesterday' })).status).toBe(400);
    await asAdmin('post', `/${mine}/cancel`).send({ reason: 'test cleanup' }).expect(200);
  });

  it('walks pages without repeats and reports the total', async () => {
    const first = (await asAdmin('get', '/').query({ status: 'CANCELLED', limit: 2, page: 1 })).body.data;
    const second = (await asAdmin('get', '/').query({ status: 'CANCELLED', limit: 2, page: 2 })).body.data;
    expect(first.total).toBeGreaterThan(2);
    expect(first.visits).toHaveLength(2);
    const seen = new Set([...first.visits, ...second.visits].map((v: any) => v.id));
    expect(seen.size).toBe(first.visits.length + second.visits.length);
  });

  it('gives the patient app one page of bookings, capped, with what it needs to go on', async () => {
    const owner = await makePatient('Paged Patient');
    for (let i = 0; i < 3; i++) {
      await prisma.serviceBooking.create({ data: { patientId: owner.patientId, serviceType: 'NURSE_VISIT',
        scheduledAt: new Date(), startLocationLat: 0, startLocationLng: 0, amount: 100, status: i === 0 ? 'COMPLETED' : 'PENDING' } });
    }
    const one = await BookingsService.getPatientBookingsPage(owner.userId, 1, 2);
    expect(one.bookings).toHaveLength(2);
    expect(one.meta).toMatchObject({ page: 1, limit: 2, total: 3, hasMore: true, counts: { COMPLETED: 1, PENDING: 2 } });
    const two = await BookingsService.getPatientBookingsPage(owner.userId, 2, 2);
    expect(two.bookings).toHaveLength(1);
    expect(two.meta.hasMore).toBe(false);
    const seen = new Set([...one.bookings, ...two.bookings].map((b: any) => b.id));
    expect(seen.size).toBe(3);
  });
});

describe('admin queue and cancellation', () => {
  it('lists the open work queue with counts and admin can cancel', async () => {
    const id = (await book(visitBody({ expectedAmount: 650 }), otherPatient)).body.data.id;
    const queue = await asAdmin('get', '/');
    expect(queue.status).toBe(200);
    const row = queue.body.data.visits.find((v: any) => v.id === id);
    expect(row).toMatchObject({ status: 'ADMIN_QUEUE', address: expect.stringContaining('Saheed Nagar'), symptoms: ['Fever', 'Body pain'] });
    expect(queue.body.data.counts).toMatchObject({ ASSIGNED: 1, CANCELLED: 9 });

    const cancel = await asAdmin('post', `/${id}/cancel`).send({ reason: 'No doctor available' });
    expect(cancel.status).toBe(200);
    expect(cancel.body.data.status).toBe('CANCELLED');
    const after = (await asAdmin('get', '/')).body.data.visits.map((v: any) => v.id);
    expect(after).not.toContain(id);
  });

  it('caps how many visits one patient can hold open', async () => {
    const solo = await makePatient('Spammer');
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await book(visitBody({ expectedAmount: 650 }), solo)).status);
    expect(results).toEqual([201, 201, 201, 400]);
  });

  it('zones with history are deactivated rather than deleted', async () => {
    const res = await asAdmin('delete', `/zones/${zoneId}`);
    expect(res.body.data).toEqual({ deleted: false, deactivated: true });
    const q = await request(app).get('/instant-visits/quote').query(NEAR).set('Authorization', `Bearer ${patient.token}`);
    expect(q.status).toBe(400);
  });
});

describe('production app wiring', () => {
  // The suite above mounts the routers directly; this checks the real app
  // mounts them at the paths the apps call, ahead of the catch-all routers.
  it('serves patient, doctor and admin endpoints through app.ts', async () => {
    const realApp = (await import('../../src/app')).default;
    const doctor = await makeDoctor('Dr Wiring', NEAR);
    const zone = await prisma.instantVisitZone.create({ data: { name: 'Wiring', city: 'Bhubaneswar', centerLat: CENTRE.lat, centerLng: CENTRE.lng, baseFee: 400 } });

    const quote = await request(realApp).get('/api/v1/instant-visits/quote').query(NEAR).set('Authorization', `Bearer ${patient.token}`);
    expect(quote.status).toBe(200);
    expect(quote.body.data.zone.id).toBe(zone.id);
    expect((await request(realApp).get('/api/v1/partner/doctor/instant-visits').set('Authorization', `Bearer ${doctor.token}`)).status).toBe(200);
    expect((await request(realApp).get('/api/v1/admin/instant-visits/zones').set('Authorization', `Bearer ${admin.token}`)).status).toBe(200);
    // Role boundaries hold at the real mount points too.
    expect((await request(realApp).get('/api/v1/admin/instant-visits').set('Authorization', `Bearer ${doctor.token}`)).status).toBe(403);
    expect((await request(realApp).get('/api/v1/partner/doctor/instant-visits').set('Authorization', `Bearer ${patient.token}`)).status).toBe(403);
    expect((await request(realApp).get('/api/v1/instant-visits/quote').query(NEAR)).status).toBe(401);
    // The availability check is public on the real app too.
    const open = await request(realApp).get('/api/v1/instant-visits/availability').query(NEAR);
    expect(open.status).toBe(200);
    expect(open.body.data.available).toBe(true);
  });
});
