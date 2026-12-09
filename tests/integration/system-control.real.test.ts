import crypto from 'crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// The outside world is stubbed; the guard, routes, auth and Postgres are real,
// and requests go through the production app.ts so route order is what ships.
const pass = () => (_req: any, _res: any, next: any) => next();
jest.mock('express-rate-limit', () => ({ __esModule: true, default: pass, rateLimit: pass }));
jest.mock('../../src/config/socket', () => ({
  getIO: () => ({ to: () => ({ emit: jest.fn() }) }), initializeSocket: jest.fn(),
}));
jest.mock('../../src/utils/razorpay', () => ({ razorpay: {
  orders: { create: jest.fn(async (o: any) => ({ id: `order_${o.receipt}`, amount: o.amount, currency: 'INR' })), fetch: jest.fn() },
  payments: { fetch: jest.fn() }, refunds: { fetch: jest.fn() },
} }));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), http: jest.fn() }, logAudit: jest.fn(), stream: { write: jest.fn() } }));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('../../src/modules/crm/lead-capture.service', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('../../src/utils/push-notification', () => ({ PushNotificationService: { sendToUser: jest.fn(async () => ({})), sendBookingToUser: jest.fn(async () => ({})) } }));
jest.mock('../../src/utils/patient-service-notify', () => ({ notifyPatientServiceUpdate: jest.fn() }));
jest.mock('../../src/utils/redis', () => ({ __esModule: true, default: { on: jest.fn(), get: jest.fn(), set: jest.fn(), incr: jest.fn() }, isRedisReady: () => false }));
jest.mock('../../src/modules/uploads/uploads.service', () => ({ UploadsService: {} }));
jest.mock('../../src/modules/locations/serviceability.service', () => ({ __esModule: true, default: { assertServiceable: jest.fn(async () => undefined) } }));

import prisma from '../../src/utils/prisma';
import config from '../../src/config';
import { SystemControl, SYSTEM_CONTROL_KEY, effectiveMode, defaultState } from '../../src/modules/system/system-control.service';
import { priceFees } from '../../src/modules/system/platform-fees.service';
import { BookingsService } from '../../src/modules/bookings/bookings.service';

let app: any;
const API = '/api/v1';
const token = (userId: string, role: string) => jwt.sign({ userId, phone: 'x', role }, config.JWT_SECRET);
let seq = 0;
const phone = () => `+9197${String(Date.now()).slice(-6)}${String(++seq).padStart(2, '0')}`;

let admin: { id: string; token: string };
let patient: { id: string; patientId: string; token: string };
let staff: { id: string; staffId: string; token: string };

const asAdmin = (m: 'get' | 'put' | 'post' | 'patch' | 'delete', path: string) =>
  (request(app) as any)[m](`${API}/admin/system${path}`).set('Authorization', `Bearer ${admin.token}`);
const asPatient = (m: 'get' | 'post', path: string) =>
  (request(app) as any)[m](`${API}${path}`).set('Authorization', `Bearer ${patient.token}`);
const asStaff = (m: 'get' | 'post', path: string) =>
  (request(app) as any)[m](`${API}${path}`).set('Authorization', `Bearer ${staff.token}`);
const allClear = () => asAdmin('post', '/all-clear').send({}).expect(200);
const status = async () => (await request(app).get(`${API}/system/status`)).body.data;

const booking = (over: Record<string, unknown> = {}) => ({
  serviceType: 'NURSE_VISIT', scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
  startLocationLat: 20.3, startLocationLng: 85.8, amount: 500, paymentMethod: 'COD', ...over,
});

beforeAll(async () => {
  const database = new URL(process.env.DATABASE_URL!);
  if (process.env.INSTANT_VISIT_REAL_DB !== '1' || database.hostname !== '127.0.0.1' ||
      !database.pathname.startsWith('/docnity_instant_test_')) throw Error('Isolated database required');
  app = (await import('../../src/app')).default;
  const a = await prisma.user.create({ data: { name: 'Ops Admin', phone: phone(), role: 'ADMIN', status: 'ACTIVE' } });
  admin = { id: a.id, token: token(a.id, 'ADMIN') };
  const p = await prisma.user.create({ data: { name: 'Asha', phone: phone(), role: 'PATIENT', patientProfile: { create: {} } }, include: { patientProfile: true } });
  patient = { id: p.id, patientId: p.patientProfile!.id, token: token(p.id, 'PATIENT') };
  const s = await prisma.user.create({ data: { name: 'Nurse', phone: phone(), role: 'STAFF', status: 'ACTIVE',
    staffProfile: { create: { staffType: 'NURSE', verificationStatus: 'APPROVED', isPublished: true } } }, include: { staffProfile: true } });
  staff = { id: s.id, staffId: s.staffProfile!.id, token: token(s.id, 'STAFF') };
  await prisma.patientWallet.upsert({ where: { userId: p.id }, create: { userId: p.id, cashBalance: 5000 }, update: { cashBalance: 5000 } });
});
afterAll(async () => { await prisma.$disconnect(); });
afterEach(async () => { await allClear(); });

describe('who may touch the switches', () => {
  it('only admin, and every switch needs a reason patients can read', async () => {
    const denied = await asPatient('post', '/admin/system/all-clear').send({});
    expect(denied.status).toBe(403);
    expect((await request(app).put(`${API}/admin/system/mode`).send({ value: 'SHUTDOWN' })).status).toBe(401);

    expect((await asAdmin('put', '/mode').send({ value: 'READ_ONLY' })).status).toBe(400);
    expect((await asAdmin('put', '/payments/COD').send({ paused: true })).status).toBe(400);
    expect((await asAdmin('put', '/categories/NURSE_VISIT').send({ paused: true, reason: 'x' })).status).toBe(400);
    expect((await asAdmin('put', '/categories/NOPE').send({ paused: true, reason: 'Testing it' })).status).toBe(400);
    expect((await asAdmin('put', '/payments/COD').send({ paused: true, reason: 'Long enough', until: '2020-01-01T00:00:00Z' })).status).toBe(400);
  });

  it('a full shutdown must be typed out, not clicked by accident', async () => {
    const reason = 'Emergency database maintenance';
    expect((await asAdmin('put', '/mode').send({ value: 'SHUTDOWN', reason })).status).toBe(400);
    expect((await asAdmin('put', '/mode').send({ value: 'SHUTDOWN', reason, confirm: 'shutdown' })).status).toBe(400);
    expect((await asAdmin('put', '/mode').send({ value: 'SHUTDOWN', reason, confirm: 'SHUTDOWN' })).status).toBe(200);
  });
});

describe('full shutdown', () => {
  const reason = 'We are fixing a technical problem and will be back shortly.';
  const until = () => new Date(Date.now() + 3_600_000).toISOString();

  it('refuses patients with the reason, and says when it should end', async () => {
    await asAdmin('put', '/mode').send({ value: 'SHUTDOWN', title: 'Back soon', reason, until: until(), confirm: 'SHUTDOWN' }).expect(200);
    const res = await asPatient('post', '/bookings').send(booking());
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'SYSTEM_SHUTDOWN', message: reason, title: 'Back soon' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(3000);
    expect((await request(app).get(`${API}/doctor`)).status).toBe(503);
    expect((await status())).toMatchObject({ mode: 'SHUTDOWN', reason, title: 'Back soon' });
    expect(await prisma.serviceBooking.count({ where: { patientId: patient.patientId } })).toBe(0);
  });

  it('lets a visit under way finish, but takes on no new work', async () => {
    await asAdmin('put', '/mode').send({ value: 'SHUTDOWN', reason, confirm: 'SHUTDOWN' }).expect(200);
    expect((await asPatient('get', '/bookings')).status).toBe(200);
    expect((await asPatient('get', '/users/me')).status).toBe(503);
    expect((await asStaff('get', '/bookings')).status).toBe(200);
    const accept = await asStaff('post', `/bookings/${crypto.randomUUID()}/accept`).send({});
    expect(accept.status).toBe(503);
    expect(accept.body.code).toBe('SYSTEM_SHUTDOWN');
  });

  it('can stop everything, active visits included', async () => {
    await asAdmin('put', '/mode').send({ value: 'SHUTDOWN', reason, keepActiveVisits: false, confirm: 'SHUTDOWN' }).expect(200);
    expect((await asPatient('get', '/bookings')).status).toBe(503);
    expect((await asStaff('get', '/bookings')).status).toBe(503);
  });

  it('never blocks what must keep working: admin, sign-in, support, money landing', async () => {
    await asAdmin('put', '/mode').send({ value: 'SHUTDOWN', reason, keepActiveVisits: false, confirm: 'SHUTDOWN' }).expect(200);
    expect((await asAdmin('get', '/')).status).toBe(200);
    expect((await request(app).get(`${API}/admin/bookings`).set('Authorization', `Bearer ${admin.token}`)).status).toBe(200);
    expect((await request(app).get(`${API}/system/status`)).status).toBe(200);
    expect((await request(app).post(`${API}/auth/login`).send({})).status).not.toBe(503);
    for (const path of ['/payments/verify', '/payments/webhook', '/payments/cancel-unpaid-service', '/patient/wallet/topup/verify']) {
      expect((await asPatient('post', path).send({})).status).not.toBe(503);
    }
    expect((await asPatient('get', `/payments/reconcile/SERVICE/${crypto.randomUUID()}`)).status).not.toBe(503);
    expect((await asPatient('get', '/tickets')).status).not.toBe(503);
  });

  it('all-clear brings everything back in one step', async () => {
    await asAdmin('put', '/mode').send({ value: 'SHUTDOWN', reason, confirm: 'SHUTDOWN' }).expect(200);
    await asAdmin('put', '/payments/ALL').send({ paused: true, reason: 'Gateway is down' }).expect(200);
    await asAdmin('put', '/categories/ALL').send({ paused: true, reason: 'No staff tonight' }).expect(200);
    await allClear();
    expect(await status()).toMatchObject({ mode: 'NORMAL', payments: {}, categories: {} });
    expect((await request(app).get(`${API}/doctor`)).status).toBe(200);
  });
});

describe('read-only mode and planned maintenance', () => {
  it('read-only lets people look but not change anything', async () => {
    await asAdmin('put', '/mode').send({ value: 'READ_ONLY', reason: 'Upgrading our database' }).expect(200);
    expect((await request(app).get(`${API}/doctor`)).status).toBe(200);
    const res = await asPatient('post', '/bookings').send(booking());
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SYSTEM_READ_ONLY');
  });

  it('planned maintenance warns first, starts on time, and ends by itself', async () => {
    const from = new Date(Date.now() + 3_600_000).toISOString();
    const until = new Date(Date.now() + 7_200_000).toISOString();
    await asAdmin('put', '/mode').send({ value: 'SHUTDOWN', title: 'Planned upgrade', reason: 'Scheduled upgrade tonight', from, until, confirm: 'SHUTDOWN' }).expect(200);

    const before = await status();
    expect(before.mode).toBe('NORMAL');
    expect(before.scheduled).toMatchObject({ mode: 'SHUTDOWN', title: 'Planned upgrade', from });
    expect((await request(app).get(`${API}/doctor`)).status).toBe(200);

    const state = await SystemControl.state();
    expect(effectiveMode(state, new Date(Date.now() + 5_400_000))).toBe('SHUTDOWN');
    expect(effectiveMode(state, new Date(Date.now() + 8_000_000))).toBe('NORMAL');
  });

  it('a pause lifts by itself at its end time', async () => {
    await asAdmin('put', '/payments/COD').send({ paused: true, reason: 'Short pause on cash', until: new Date(Date.now() + 60_000).toISOString() }).expect(200);
    expect((await status()).payments.COD).toBeDefined();
    const row = await prisma.appConfig.findUniqueOrThrow({ where: { key: SYSTEM_CONTROL_KEY } });
    const stored = JSON.parse(row.value);
    stored.payments.COD.until = new Date(Date.now() - 1000).toISOString();
    await prisma.appConfig.update({ where: { key: SYSTEM_CONTROL_KEY }, data: { value: JSON.stringify(stored) } });
    SystemControl.clearCache();
    expect((await status()).payments.COD).toBeUndefined();
    expect((await asPatient('post', '/bookings').send(booking({ idempotencyKey: `exp-${crypto.randomUUID()}` }))).status).toBe(201);
  });
});

describe('pausing payment methods', () => {
  const reason = 'Our payment partner is having problems.';

  it('refuses that method with the reason; other methods still work', async () => {
    await asAdmin('put', '/payments/ONLINE').send({ paused: true, reason }).expect(200);
    const online = await asPatient('post', '/bookings').send(booking({ paymentMethod: 'ONLINE' }));
    expect(online.status).toBe(503);
    expect(online.body).toMatchObject({ code: 'PAYMENT_PAUSED', method: 'ONLINE', message: reason });
    const split = await asPatient('post', '/bookings').send(booking({ paymentMethod: undefined, payments: [{ method: 'WALLET', amount: 100 }, { method: 'ONLINE', amount: 400 }] }));
    expect(split.status).toBe(503);

    const cash = await asPatient('post', '/bookings').send(booking({ idempotencyKey: `cash-${crypto.randomUUID()}` }));
    expect(cash.status).toBe(201);
    expect((await status()).payments.ONLINE).toEqual({ reason, until: null });
  });

  it('stops new gateway orders, but lets payments already taken land', async () => {
    await asAdmin('put', '/payments/ONLINE').send({ paused: true, reason }).expect(200);
    const order = await asPatient('post', '/payments/create-order').send({ bookingId: crypto.randomUUID(), bookingType: 'SERVICE' });
    expect(order.status).toBe(503);
    expect(order.body.code).toBe('PAYMENT_PAUSED');
    expect((await asPatient('post', '/patient/wallet/topup/create-order').send({ amount: 100 })).status).toBe(503);
    expect((await asPatient('post', '/payments/verify').send({})).status).not.toBe(503);
    expect((await asPatient('get', `/payments/reconcile/SERVICE/${crypto.randomUUID()}`)).status).not.toBe(503);
  });

  it('covers cash and wallet too, in every request shape', async () => {
    await asAdmin('put', '/payments/COD').send({ paused: true, reason: 'No cash visits today' }).expect(200);
    expect((await asPatient('post', '/bookings').send(booking())).body.code).toBe('PAYMENT_PAUSED');
    await asAdmin('put', '/payments/COD').send({ paused: false }).expect(200);

    await asAdmin('put', '/payments/WALLET').send({ paused: true, reason: 'Wallet is under maintenance' }).expect(200);
    expect((await asPatient('post', '/bookings').send(booking({ walletAmount: 100 }))).body.method).toBe('WALLET');
    expect((await asPatient('post', '/bookings').send(booking({ paymentMethod: undefined, payments: [{ method: 'WALLET', amount: 500 }] }))).body.code).toBe('PAYMENT_PAUSED');
    expect((await asPatient('post', '/patient/wallet/redeem').send({ amount: 10 })).body.code).toBe('PAYMENT_PAUSED');
  });

  it('pausing all payments stops every new booking', async () => {
    await asAdmin('put', '/payments/ALL').send({ paused: true, reason }).expect(200);
    for (const method of ['COD', 'ONLINE', 'WALLET']) {
      const res = await asPatient('post', '/bookings').send(booking({ paymentMethod: method }));
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ method: 'ALL', message: reason });
    }
  });
});

describe('pausing bookings by service', () => {
  it('stops that category only, on every route that creates one', async () => {
    const reason = 'No nurses available in your area tonight.';
    await asAdmin('put', '/categories/NURSE_VISIT').send({ paused: true, reason }).expect(200);
    const res = await asPatient('post', '/bookings').send(booking());
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'BOOKINGS_PAUSED', category: 'NURSE_VISIT', message: reason });
    expect((await asPatient('post', '/nursing/requests').send({})).body.code).toBe('BOOKINGS_PAUSED');
    expect((await asPatient('post', '/bookings').send(booking({ serviceType: 'CARETAKER', idempotencyKey: `care-${crypto.randomUUID()}` }))).status).toBe(201);
  });

  it.each([
    ['DOCTOR_VISIT', '/doctor/bookings'],
    ['INSTANT_HOME_VISIT', '/instant-visits'],
    ['LAB_TEST', '/labs/book'],
    ['MEDICINE_ORDER', '/pharmacy/order'],
    ['MEDICAL_EQUIPMENT', '/equipment/rent'],
  ])('%s is stopped at %s', async (category, path) => {
    await asAdmin('put', `/categories/${category}`).send({ paused: true, reason: 'Paused for testing' }).expect(200);
    expect((await asPatient('post', path).send({})).body).toMatchObject({ code: 'BOOKINGS_PAUSED', category });
  });

  it('ALL stops every service, and existing bookings stay readable', async () => {
    await asAdmin('put', '/categories/ALL').send({ paused: true, reason: 'Not taking bookings today' }).expect(200);
    expect((await asPatient('post', '/bookings').send(booking({ serviceType: 'LAB_TEST' }))).status).toBe(503);
    expect((await asPatient('get', '/bookings')).status).toBe(200);
  });
});

describe('pausing features', () => {
  it('stops sign-ups, coupons, wallet top-ups and withdrawals, but not signing in', async () => {
    await asAdmin('put', '/features/SIGNUPS').send({ paused: true, reason: 'New accounts are paused today' }).expect(200);
    const signup = await request(app).post(`${API}/auth/phone-otp/signup/request`).send({ phone: phone() });
    expect(signup.status).toBe(503);
    expect(signup.body.message).toBe('New accounts are paused today');
    expect((await request(app).post(`${API}/auth/register`).send({})).status).toBe(503);
    expect((await request(app).post(`${API}/auth/login`).send({})).status).not.toBe(503);

    await asAdmin('put', '/features/COUPONS').send({ paused: true, reason: 'Offers are paused today' }).expect(200);
    expect((await asPatient('post', '/coupons/validate').send({})).body.feature).toBe('COUPONS');
    expect((await asPatient('post', '/bookings').send(booking({ couponCode: 'SAVE10' }))).body.feature).toBe('COUPONS');

    await asAdmin('put', '/features/WALLET_TOPUP').send({ paused: true, reason: 'Top-ups are paused today' }).expect(200);
    expect((await asPatient('post', '/patient/wallet/topup/create-order').send({})).body.feature).toBe('WALLET_TOPUP');
    await asAdmin('put', '/features/WALLET_WITHDRAWAL').send({ paused: true, reason: 'Withdrawals are paused' }).expect(200);
    expect((await asPatient('post', '/patient/wallet/withdraw').send({})).body.feature).toBe('WALLET_WITHDRAWAL');
  });
});

describe('fees', () => {
  it('prices flat, percent, capped, waived and service-only fees', () => {
    const rule = (over: any) => ({ id: 'r', label: 'Fee', chargeType: 'FLAT', value: 49, serviceTypes: [], freeAbove: null, maxAmount: null, ...over });
    expect(priceFees([rule({})], 'NURSE_VISIT', 500).total).toBe(49);
    expect(priceFees([rule({ chargeType: 'PERCENT', value: 5 })], 'NURSE_VISIT', 999).total).toBe(50);
    expect(priceFees([rule({ chargeType: 'PERCENT', value: 10, maxAmount: 30 })], 'NURSE_VISIT', 1000).total).toBe(30);
    expect(priceFees([rule({ freeAbove: 500 })], 'NURSE_VISIT', 500).total).toBe(0);
    expect(priceFees([rule({ freeAbove: 500 })], 'NURSE_VISIT', 499).total).toBe(49);
    expect(priceFees([rule({ serviceTypes: ['LAB_TEST'] })], 'NURSE_VISIT', 500).total).toBe(0);
    expect(priceFees([rule({ label: 'A' }), rule({ label: 'B', value: 1 })], 'X', 10).lines.map((l) => l.label)).toEqual(['A', 'B']);
  });

  describe('charged at checkout', () => {
    let feeIds: string[] = [];
    beforeAll(async () => {
      const platform = await asAdmin('post', '/fees').send({ label: 'Platform fee', value: 49 }).expect(201);
      const handling = await asAdmin('post', '/fees').send({ label: 'Handling fee', chargeType: 'PERCENT', value: 2, serviceTypes: ['LAB_TEST'] }).expect(201);
      feeIds = [platform.body.data.id, handling.body.data.id];
    });
    afterAll(async () => { for (const id of feeIds) await prisma.platformFee.delete({ where: { id } }); });

    it('validates fee rules', async () => {
      expect((await asAdmin('post', '/fees').send({ label: 'Silly', chargeType: 'PERCENT', value: 150 })).status).toBe(400);
      expect((await asAdmin('post', '/fees').send({ label: 'Bad', value: 10, serviceTypes: ['NOPE'] })).status).toBe(400);
      expect((await request(app).get(`${API}/admin/system/fees`)).status).toBe(401);
    });

    it('quotes publicly, so the app can show it before anyone signs in', async () => {
      const nurse = await request(app).get(`${API}/system/fees/quote`).query({ serviceType: 'NURSE_VISIT', amount: 500 });
      expect(nurse.body.data.total).toBe(49);
      const lab = await request(app).get(`${API}/system/fees/quote`).query({ serviceType: 'LAB_TEST', amount: 1000 });
      expect(lab.body.data).toMatchObject({ total: 69 });
      expect(lab.body.data.lines.map((l: any) => l.label)).toEqual(['Platform fee', 'Handling fee']);
    });

    it('charges the fee, records it apart, and refuses an out-of-date quote', async () => {
      const stale = await asPatient('post', '/bookings').send(booking({ amount: 520, feesQuoted: 20, idempotencyKey: `stale-${crypto.randomUUID()}` }));
      expect(stale.status).toBe(409);
      expect(stale.body.message).toMatch(/₹49/);

      const res = await asPatient('post', '/bookings').send(booking({ amount: 549, feesQuoted: 49, idempotencyKey: `fee-${crypto.randomUUID()}` }));
      expect(res.status).toBe(201);
      const id = (res.body.data.booking ?? res.body.data).id;
      const row = await prisma.serviceBooking.findUniqueOrThrow({ where: { id }, include: { paymentSplits: true } });
      expect(Number(row.amount)).toBe(549);
      expect(row.paymentSplits.map((s) => [s.method, Number(s.amount)])).toEqual([['COD', 549]]);
      const fees = await prisma.bookingFee.findMany({ where: { bookingId: id } });
      expect(fees.map((f) => [f.label, Number(f.amount)])).toEqual([['Platform fee', 49]]);
    });

    it('a part-wallet checkout adds up with the fee included', async () => {
      const res = await asPatient('post', '/bookings').send(booking({ amount: 549, feesQuoted: 49, paymentMethod: undefined,
        payments: [{ method: 'WALLET', amount: 100 }, { method: 'COD', amount: 449 }], idempotencyKey: `split-${crypto.randomUUID()}` }));
      expect(res.status).toBe(201);
      const short = await asPatient('post', '/bookings').send(booking({ amount: 549, feesQuoted: 49, paymentMethod: undefined,
        payments: [{ method: 'COD', amount: 500 }], idempotencyKey: `short-${crypto.randomUUID()}` }));
      expect(short.status).toBe(400); // paying the service without the fee
    });

    it('the fee is on the price before a coupon, and the coupon does not touch it', async () => {
      await prisma.coupon.create({ data: { code: `FEE${seq}`, discountType: 'PERCENTAGE', discountValue: 10 } });
      const res = await asPatient('post', '/bookings').send(booking({ amount: 450 + 49, feesQuoted: 49, couponCode: `FEE${seq}`, discountAmount: 50, idempotencyKey: `coup-${crypto.randomUUID()}` }));
      expect(res.status).toBe(201);
      const id = (res.body.data.booking ?? res.body.data).id;
      expect(Number((await prisma.serviceBooking.findUniqueOrThrow({ where: { id } })).amount)).toBe(499);
    });

    it('older app builds that send no fee are not charged one', async () => {
      const res = await asPatient('post', '/bookings').send(booking({ idempotencyKey: `old-${crypto.randomUUID()}` }));
      expect(res.status).toBe(201);
      const id = (res.body.data.booking ?? res.body.data).id;
      expect(await prisma.bookingFee.count({ where: { bookingId: id } })).toBe(0);
      expect(Number((await prisma.serviceBooking.findUniqueOrThrow({ where: { id } })).amount)).toBe(500);
    });

    it('fees never reach the provider: payout is 80% of the service alone', async () => {
      const res = await asPatient('post', '/bookings').send(booking({ amount: 549, feesQuoted: 49, idempotencyKey: `pay-${crypto.randomUUID()}` }));
      const id = (res.body.data.booking ?? res.body.data).id;
      await prisma.serviceBooking.update({ where: { id }, data: { staffId: staff.staffId, status: 'IN_PROGRESS', isPaid: true, paymentStatus: 'PAID' } });
      await prisma.bookingPaymentSplit.updateMany({ where: { bookingId: id }, data: { status: 'PAID' } });
      await prisma.attendanceSession.deleteMany({ where: { bookingId: id } });
      await BookingsService.updateStatus(staff.id, 'ADMIN' as any, id, 'COMPLETED' as any);
      const txn = await prisma.walletTransaction.findFirstOrThrow({ where: { bookingId: id } });
      expect(Number(txn.amount)).toBe(400); // 80% of 500, not of 549
    });

    it('deleting a fee keeps what bookings were charged', async () => {
      const temp = (await asAdmin('post', '/fees').send({ label: 'Temporary', value: 5, serviceTypes: ['CARETAKER'] })).body.data;
      const res = await asPatient('post', '/bookings').send(booking({ serviceType: 'CARETAKER', amount: 554, feesQuoted: 54, idempotencyKey: `tmp-${crypto.randomUUID()}` }));
      expect(res.status).toBe(201);
      await asAdmin('delete', `/fees/${temp.id}`).expect(200);
      const id = (res.body.data.booking ?? res.body.data).id;
      expect(await prisma.bookingFee.count({ where: { bookingId: id } })).toBe(2);
    });
  });
});

describe('notices', () => {
  it('reach the right audience, inside their window', async () => {
    const make = (body: any) => asAdmin('post', '/notices').send({ title: 'Heads up', message: 'Something to know', ...body }).expect(201);
    const all = (await make({ severity: 'WARNING' })).body.data;
    const providers = (await make({ audience: 'PROVIDER' })).body.data;
    const future = (await make({ startsAt: new Date(Date.now() + 3_600_000).toISOString() })).body.data;
    const past = (await make({ endsAt: new Date(Date.now() - 1000).toISOString() })).body.data;
    const off = (await make({ isActive: false })).body.data;

    const seen = (await status()).notices.map((n: any) => n.id);
    expect(seen).toContain(all.id);
    for (const hidden of [providers, future, past, off]) expect(seen).not.toContain(hidden.id);
    const forProviders = (await request(app).get(`${API}/system/status`).query({ audience: 'PROVIDER' })).body.data.notices.map((n: any) => n.id);
    expect(forProviders).toEqual(expect.arrayContaining([all.id, providers.id]));

    await asAdmin('patch', `/notices/${all.id}`).send({ isActive: false }).expect(200);
    expect((await status()).notices.map((n: any) => n.id)).not.toContain(all.id);
    await asAdmin('delete', `/notices/${all.id}`).expect(200);
    expect((await asAdmin('patch', `/notices/${all.id}`).send({ isActive: true })).status).toBe(404);
  });
});

describe('app version', () => {
  it('publishes the minimum and latest build per platform', async () => {
    expect((await asAdmin('put', '/app-version/android').send({ minBuild: 5, latestBuild: 3 })).status).toBe(400);
    await asAdmin('put', '/app-version/android').send({ minBuild: 3, latestBuild: 4, storeUrl: 'https://play.google.com/store/apps/details?id=com.docnity.user', message: 'Please update' }).expect(200);
    expect((await status()).appVersion.android).toMatchObject({ minBuild: 3, latestBuild: 4 });
    await allClear();
    expect((await status()).appVersion.android.minBuild).toBe(3); // an incident ending does not undo this
    await asAdmin('put', '/app-version/android').send({ minBuild: 0, latestBuild: 0 }).expect(200);
  });
});

describe('provider app version', () => {
  it('is separate from the patient app: each audience gets its own rules', async () => {
    const providerStatus = async () => (await request(app).get(`${API}/system/status`).query({ audience: 'PROVIDER' })).body.data;
    expect((await asAdmin('put', '/provider-app-version/android').send({ minBuild: 9, latestBuild: 2 })).status).toBe(400);
    expect((await asPatient('put' as any, '/admin/system/provider-app-version/android').send({ minBuild: 1, latestBuild: 1 })).status).toBe(403);

    await asAdmin('put', '/provider-app-version/android').send({
      minBuild: 2, latestBuild: 4, storeUrl: 'https://play.google.com/store/apps/details?id=com.docnity.expert', message: 'Please update the provider app',
    }).expect(200);
    expect((await providerStatus()).appVersion.android).toMatchObject({ minBuild: 2, latestBuild: 4, message: 'Please update the provider app' });
    expect((await status()).appVersion.android.minBuild).toBe(0); // patients untouched

    await asAdmin('put', '/app-version/android').send({ minBuild: 7, latestBuild: 8 }).expect(200);
    expect((await providerStatus()).appVersion.android.minBuild).toBe(2); // and the other way round
    expect((await status()).appVersion.android.minBuild).toBe(7);

    await allClear();
    expect((await providerStatus()).appVersion.android.minBuild).toBe(2); // an incident ending does not undo this
    const { entries } = (await asAdmin('get', '/audit').query({ limit: 5 })).body.data;
    expect(entries.map((e: any) => e.action)).toContain('PROVIDER_APP_VERSION_SET');

    await asAdmin('put', '/provider-app-version/android').send({ minBuild: 0, latestBuild: 0 }).expect(200);
    await asAdmin('put', '/app-version/android').send({ minBuild: 0, latestBuild: 0 }).expect(200);
  });

  it('a state saved before provider rules existed still reads as no rule', async () => {
    const row = await prisma.appConfig.findUniqueOrThrow({ where: { key: SYSTEM_CONTROL_KEY } });
    const stored = JSON.parse(row.value);
    delete stored.providerAppVersion;
    await prisma.appConfig.update({ where: { key: SYSTEM_CONTROL_KEY }, data: { value: JSON.stringify(stored) } });
    SystemControl.clearCache();
    const res = await request(app).get(`${API}/system/status`).query({ audience: 'PROVIDER' });
    expect(res.body.data.appVersion.android).toMatchObject({ minBuild: 0, latestBuild: 0 });
  });
});

describe('featured coupon', () => {
  let n = 0;
  const makeCoupon = (over: Record<string, unknown> = {}) => prisma.coupon.create({ data: {
    code: `FEATURE${Date.now()}${++n}`, title: 'Festive offer', discountType: 'PERCENTAGE', discountValue: 20, maxDiscount: 200, usageLimit: 50, ...over,
  } });
  const feature = (couponId: string | null, enabled = true) => asAdmin('put', '/featured-coupon').send({ enabled, couponId });
  const issue = async () => (await asAdmin('get', '')).body.data.featuredCouponIssue;
  afterEach(async () => { await feature(null, false).expect(200); });

  it('only an admin can feature one, and it must be a coupon everyone can use', async () => {
    const coupon = await makeCoupon();
    expect((await asPatient('post', '/admin/system/all-clear').send({})).status).toBe(403);
    expect((await (request(app) as any).put(`${API}/admin/system/featured-coupon`).set('Authorization', `Bearer ${patient.token}`).send({ enabled: true, couponId: coupon.id })).status).toBe(403);
    expect((await feature(null)).status).toBe(400);
    expect((await feature('7d9f3c1e-5b1a-4c58-9a44-2f1f4f6a7b10')).status).toBe(404);
    expect((await feature((await makeCoupon({ assignedUserId: patient.id })).id)).status).toBe(400);
    expect((await feature((await makeCoupon({ isActive: false })).id)).status).toBe(400);
    expect((await feature((await makeCoupon({ validUntil: new Date(Date.now() - 1000) })).id)).status).toBe(400);
    expect((await feature((await makeCoupon({ usageLimit: 1, usedCount: 1 })).id)).status).toBe(400);
    expect((await status()).featuredCoupon).toBeNull();
  });

  it('on: every patient is told, without signing in; off: gone, with the choice remembered', async () => {
    const coupon = await makeCoupon();
    await feature(coupon.id).expect(200);
    const shown = (await status()).featuredCoupon;
    expect(shown).toMatchObject({ id: coupon.id, code: coupon.code, title: 'Festive offer', discountType: 'PERCENTAGE', discountValue: 20, maxDiscount: 200 });
    expect(shown.featuredSince).toBeTruthy();
    expect(shown.usageLimit).toBeUndefined();
    expect(shown.usedCount).toBeUndefined();
    const provider = await request(app).get(`${API}/system/status`).query({ audience: 'PROVIDER' });
    expect(provider.body.data.featuredCoupon).toBeNull();

    const state = (await feature(coupon.id, false).expect(200)).body.data;
    expect(state.featuredCoupon).toMatchObject({ enabled: false, couponId: coupon.id });
    expect((await status()).featuredCoupon).toBeNull();
    const { entries } = (await asAdmin('get', '/audit').query({ limit: 5 })).body.data;
    expect(entries.map((e: any) => e.action)).toEqual(expect.arrayContaining(['FEATURED_COUPON_ON', 'FEATURED_COUPON_OFF']));
  });

  it('saving again is the same run; switching back on or changing coupon is a new one', async () => {
    const first = await makeCoupon();
    const second = await makeCoupon();
    await feature(first.id).expect(200);
    const since = (await status()).featuredCoupon.featuredSince;
    await new Promise((r) => setTimeout(r, 5));
    await feature(first.id).expect(200);
    expect((await status()).featuredCoupon.featuredSince).toBe(since);

    await feature(second.id).expect(200);
    const changed = (await status()).featuredCoupon;
    expect(changed.id).toBe(second.id);
    expect(changed.featuredSince).not.toBe(since);

    await feature(second.id, false).expect(200);
    await new Promise((r) => setTimeout(r, 5));
    await feature(second.id).expect(200);
    expect((await status()).featuredCoupon.featuredSince).not.toBe(changed.featuredSince);
  });

  it.each([
    ['switched off', { isActive: false }, 'switched off'],
    ['expired', { validUntil: new Date(Date.now() - 1000) }, 'expired'],
    ['used up', { usedCount: 50 }, 'no uses left'],
  ])('stops showing once the coupon is %s, and tells the admin why', async (_name, change, why) => {
    const coupon = await makeCoupon();
    await feature(coupon.id).expect(200);
    await prisma.coupon.update({ where: { id: coupon.id }, data: change });
    expect((await status()).featuredCoupon).toBeNull();
    expect(await issue()).toContain(why);
  });

  it('a deleted coupon stops showing rather than breaking the status', async () => {
    const coupon = await makeCoupon();
    await feature(coupon.id).expect(200);
    await prisma.coupon.delete({ where: { id: coupon.id } });
    const res = await request(app).get(`${API}/system/status`);
    expect(res.status).toBe(200);
    expect(res.body.data.featuredCoupon).toBeNull();
    expect(await issue()).toContain('deleted');
  });

  it('one that has not started waits for its start time', async () => {
    const coupon = await makeCoupon({ validFrom: new Date(Date.now() + 3_600_000) });
    await feature(coupon.id).expect(200);
    expect((await status()).featuredCoupon).toBeNull();
    expect(await issue()).toContain('not started');
    await prisma.coupon.update({ where: { id: coupon.id }, data: { validFrom: new Date(Date.now() - 1000) } });
    expect((await status()).featuredCoupon.id).toBe(coupon.id);
  });

  it('hides during an incident, and all-clear brings it back with the same run', async () => {
    const coupon = await makeCoupon();
    await feature(coupon.id).expect(200);
    const since = (await status()).featuredCoupon.featuredSince;

    await asAdmin('put', '/features/COUPONS').send({ paused: true, reason: 'Abuse' }).expect(200);
    expect((await status()).featuredCoupon).toBeNull();
    expect(await issue()).toContain('paused');
    await allClear();
    expect((await status()).featuredCoupon.featuredSince).toBe(since);

    await asAdmin('put', '/mode').send({ value: 'READ_ONLY', reason: 'Upgrade in progress' }).expect(200);
    expect((await status()).featuredCoupon).toBeNull();
    await allClear();
    expect((await status()).featuredCoupon.id).toBe(coupon.id);
  });

  it('a state saved before this existed reads as off', async () => {
    const row = await prisma.appConfig.findUniqueOrThrow({ where: { key: SYSTEM_CONTROL_KEY } });
    const stored = JSON.parse(row.value);
    delete stored.featuredCoupon;
    await prisma.appConfig.update({ where: { key: SYSTEM_CONTROL_KEY }, data: { value: JSON.stringify(stored) } });
    SystemControl.clearCache();
    expect((await status()).featuredCoupon).toBeNull();
  });
});

describe('festive theme', () => {
  const setTheme = (theme: string | null) => asAdmin('put', '/festive-theme').send({ theme });
  afterEach(async () => { await setTheme(null).expect(200); });

  it('only an admin can set it, and only to a known festival', async () => {
    expect((await (request(app) as any).put(`${API}/admin/system/festive-theme`).set('Authorization', `Bearer ${patient.token}`).send({ theme: 'DIWALI' })).status).toBe(403);
    expect((await setTheme('NOT_A_FESTIVAL')).status).toBe(400);
    expect((await asAdmin('put', '/festive-theme').send({})).status).toBe(400);
    expect((await status()).festiveTheme).toBeNull();
  });

  it('one at a time: choosing another replaces it, and off clears it', async () => {
    await setTheme('DIWALI').expect(200);
    expect((await status()).festiveTheme).toBe('DIWALI');
    await setTheme('HOLI').expect(200);
    expect((await status()).festiveTheme).toBe('HOLI');
    await setTheme(null).expect(200);
    expect((await status()).festiveTheme).toBeNull();
    const { entries } = (await asAdmin('get', '/audit').query({ limit: 5 })).body.data;
    expect(entries.map((e: any) => e.action)).toEqual(expect.arrayContaining(['FESTIVE_THEME_ON', 'FESTIVE_THEME_OFF']));
  });

  it('marks each run: saving it again keeps the mark, turning it on again changes it', async () => {
    await setTheme('DIWALI').expect(200);
    const first = (await status()).festiveThemeSince;
    expect(first).toEqual(expect.any(String));
    await setTheme('DIWALI').expect(200);
    expect((await status()).festiveThemeSince).toBe(first);
    await setTheme(null).expect(200);
    expect((await status()).festiveThemeSince).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await setTheme('DIWALI').expect(200);
    expect((await status()).festiveThemeSince).not.toBe(first);
  });

  it('is for patients, and an incident ending does not undo it', async () => {
    await setTheme('EID').expect(200);
    const provider = await request(app).get(`${API}/system/status`).query({ audience: 'PROVIDER' });
    expect(provider.body.data.festiveTheme).toBeNull();
    await allClear();
    expect((await status()).festiveTheme).toBe('EID');
  });

  it('a state saved before this existed reads as off', async () => {
    const row = await prisma.appConfig.findUniqueOrThrow({ where: { key: SYSTEM_CONTROL_KEY } });
    const stored = JSON.parse(row.value);
    delete stored.festiveTheme;
    await prisma.appConfig.update({ where: { key: SYSTEM_CONTROL_KEY }, data: { value: JSON.stringify(stored) } });
    SystemControl.clearCache();
    expect((await status()).festiveTheme).toBeNull();
  });
});

describe('robustness', () => {
  it('records who changed what, and why', async () => {
    await asAdmin('put', '/payments/ONLINE').send({ paused: true, reason: 'Audit me please' }).expect(200);
    const { entries, total } = (await asAdmin('get', '/audit').query({ limit: 5 })).body.data;
    expect(total).toBeGreaterThan(0);
    expect(entries[0]).toMatchObject({ actorName: 'Ops Admin', action: 'PAYMENT_PAUSED', target: 'ONLINE', reason: 'Audit me please' });
    expect((await asAdmin('get', '/audit').query({ limit: 500 })).status).toBe(400);
  });

  it('two admins acting at once do not overwrite each other', async () => {
    const categories = ['DOCTOR_VISIT', 'NURSE_VISIT', 'CARETAKER', 'LAB_TEST', 'PHYSIOTHERAPY', 'INJECTION', 'AMBULANCE', 'MEDICINE_ORDER'];
    const before = (await SystemControl.state()).version;
    await Promise.all(categories.map((c) => asAdmin('put', `/categories/${c}`).send({ paused: true, reason: `Pausing ${c}` }).expect(200)));
    const paused = Object.keys((await status()).categories);
    expect(paused.sort()).toEqual([...categories].sort());
    expect((await SystemControl.state()).version).toBe(before + categories.length);
  });

  it('a database failure keeps enforcing the last known state', async () => {
    await asAdmin('put', '/payments/COD').send({ paused: true, reason: 'Cash paused for this test' }).expect(200);
    const spy = jest.spyOn(prisma.appConfig, 'findUnique').mockRejectedValue(new Error('database down'));
    const realNow = Date.now;
    const later = realNow() + 60_000;
    jest.spyOn(Date, 'now').mockImplementation(() => later); // past the cache
    try {
      expect((await SystemControl.state()).payments.COD?.paused).toBe(true);
    } finally {
      spy.mockRestore();
      (Date.now as jest.Mock).mockRestore();
    }
  });

  it('an unreadable state does not lock everyone out', async () => {
    await prisma.appConfig.upsert({ where: { key: SYSTEM_CONTROL_KEY }, create: { key: SYSTEM_CONTROL_KEY, value: '{oops' }, update: { value: '{oops' } });
    SystemControl.clearCache();
    expect((await SystemControl.state()).mode).toEqual(defaultState().mode);
    expect((await request(app).get(`${API}/doctor`)).status).toBe(200);
  });

  it('an invalid or expired token gets the patient treatment, not the admin bypass', async () => {
    await asAdmin('put', '/mode').send({ value: 'SHUTDOWN', reason: 'Maintenance going on', keepActiveVisits: false, confirm: 'SHUTDOWN' }).expect(200);
    const forged = jwt.sign({ userId: admin.id, role: 'ADMIN' }, 'not-the-secret');
    const expired = jwt.sign({ userId: admin.id, role: 'ADMIN' }, config.JWT_SECRET, { expiresIn: -10 });
    for (const bad of [forged, expired]) {
      expect((await request(app).get(`${API}/doctor`).set('Authorization', `Bearer ${bad}`)).status).toBe(503);
    }
  });
});
