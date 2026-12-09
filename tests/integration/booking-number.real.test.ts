import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// Only the outside world is stubbed: routes, validation, auth, Prisma and
// Postgres are all real, and the database went through the real migration.
jest.mock('../../src/config/socket', () => ({
  getIO: () => ({ to: () => ({ emit: () => undefined }), emit: () => undefined }),
}));
jest.mock('../../src/utils/razorpay', () => ({ razorpay: {
  orders: { create: jest.fn(), fetch: jest.fn() }, payments: { fetch: jest.fn() }, refunds: { create: jest.fn() },
} }));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, logAudit: jest.fn(), default: {
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), http: jest.fn(),
} }));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('../../src/modules/crm/lead-capture.service', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('../../src/utils/push-notification', () => ({ PushNotificationService: {
  sendToUser: jest.fn(async () => ({})), sendBookingToUser: jest.fn(async () => ({})),
} }));
jest.mock('../../src/utils/redis', () => ({ __esModule: true, isRedisReady: () => false, default: {
  on: jest.fn(), get: jest.fn(async () => null), set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1),
  setex: jest.fn(async () => 'OK'), expire: jest.fn(async () => 1), incr: jest.fn(async () => 1),
  status: 'end', quit: jest.fn(), disconnect: jest.fn(),
} }));
jest.mock('../../src/modules/uploads/uploads.service', () => ({ UploadsService: {} }));
jest.mock('../../src/modules/providers/provider-profile-policy', () => ({
  ...jest.requireActual('../../src/modules/providers/provider-profile-policy'),
  assertProviderProfileComplete: () => undefined,
}));

import prisma from '../../src/utils/prisma';
import config from '../../src/config';
import { errorHandler } from '../../src/middleware/error.middleware';
import { adminInstantVisitRoutes, doctorInstantVisitRoutes, patientInstantVisitRoutes } from '../../src/modules/instant-visit/instant-visit.routes';
import partnerDoctorRoutes from '../../src/modules/partner/doctor/partner-doctor.routes';
import bookingRoutes from '../../src/modules/bookings/bookings.routes';
import doctorRoutes from '../../src/modules/doctor/doctor.routes';
import { AdminController } from '../../src/modules/admin/admin.controller';
import { authenticate, restrictTo } from '../../src/middleware/auth.middleware';
import { bookingIdFromTyped, bookingNumberFrom, bookingReference, bookingReferenceById, bookingReferencesFor, formatBookingNumber } from '../../src/utils/booking-reference';
import { Role } from '@prisma/client';

const app = express();
app.use(express.json());
app.use('/instant-visits', patientInstantVisitRoutes);
app.use('/partner/doctor/instant-visits', doctorInstantVisitRoutes);
app.use('/admin/instant-visits', adminInstantVisitRoutes);
app.use('/partner/doctor', partnerDoctorRoutes);
app.use('/bookings', bookingRoutes);
app.use('/doctor', doctorRoutes);
app.get('/admin/bookings', authenticate, restrictTo(Role.ADMIN), AdminController.listBookings);
app.use(errorHandler);

const NEAR = { lat: 20.3051, lng: 85.8245 };
const FUTURE = () => new Date(Date.now() + 86_400_000);

const token = (userId: string, role: string) => jwt.sign({ userId, phone: 'x', role }, config.JWT_SECRET);
const bearer = (t: string) => `Bearer ${t}`;
let seq = 0;
const phone = () => `+9197${String(Date.now()).slice(-6)}${String(++seq).padStart(2, '0')}`;

async function makePatient(name = 'Asha Rout') {
  const user = await prisma.user.create({
    data: { name, phone: phone(), role: 'PATIENT', status: 'ACTIVE', patientProfile: { create: {} } },
    include: { patientProfile: true },
  });
  return { userId: user.id, token: token(user.id, 'PATIENT'), patientId: user.patientProfile!.id };
}

async function makeDoctor(name = 'Dr. Mohanty') {
  const user = await prisma.user.create({
    data: { name, phone: phone(), role: 'STAFF', status: 'ACTIVE',
      staffProfile: { create: { staffType: 'DOCTOR', verificationStatus: 'APPROVED', isOnline: true, isPublished: true,
        latitude: NEAR.lat, longitude: NEAR.lng, doctorProfile: { create: { consultationHome: true } } } } },
    include: { staffProfile: { include: { doctorProfile: true } } },
  });
  return { userId: user.id, token: token(user.id, 'STAFF'), staffId: user.staffProfile!.id, doctorId: user.staffProfile!.doctorProfile!.id };
}

type Patient = Awaited<ReturnType<typeof makePatient>>;
type Doctor = Awaited<ReturnType<typeof makeDoctor>>;

const doctorBooking = (patient: Patient, doctor: Doctor, over: Record<string, unknown> = {}) =>
  prisma.doctorBooking.create({ data: {
    patientId: patient.patientId, doctorId: doctor.doctorId,
    consultationType: 'VIDEO', bookingMode: 'SPECIFIC', patientDetails: JSON.stringify({ name: 'Asha' }),
    scheduledAt: FUTURE(), amount: 500, doctorFee: 400, status: 'PENDING', isPaid: true, paymentStatus: 'PAID',
    completionOtp: '4821', ...over,
  } as any });

const asDoctor = (d: Doctor, method: 'get' | 'post' | 'patch', path: string) =>
  (request(app) as any)[method](`/partner/doctor${path}`).set('Authorization', bearer(d.token));

let admin: { token: string };
let patient: Patient;

async function book(who: Patient) {
  const quote = await request(app).get('/instant-visits/quote').query(NEAR).set('Authorization', bearer(who.token));
  expect(quote.status).toBe(200);
  const res = await request(app).post('/instant-visits').set('Authorization', bearer(who.token)).send({
    lat: NEAR.lat, lng: NEAR.lng, address: 'Plot 12, Saheed Nagar, Bhubaneswar, 751007',
    symptoms: ['Fever'], patientName: 'Asha Rout', patientPhone: '+919876543210', patientAge: 34, patientGender: 'female',
    concern: 'High fever', expectedAmount: quote.body.data.total ?? quote.body.data.price?.amount ?? quote.body.data.amount,
    paymentMethod: 'COD', idempotencyKey: `test-${crypto.randomUUID()}`,
  });
  return res;
}

beforeAll(async () => {
  const database = new URL(process.env.DATABASE_URL!);
  if (process.env.BOOKING_NUMBER_REAL_DB !== '1' || database.hostname !== '127.0.0.1' ||
      !database.pathname.startsWith('/docnity_booking_number_test_')) throw Error('Isolated database required');

  const a = await prisma.user.create({ data: { name: 'Ops Admin', phone: phone(), role: 'ADMIN', status: 'ACTIVE' } });
  admin = { token: token(a.id, 'ADMIN') };
  patient = await makePatient();

  const location = await prisma.location.create({ data: {
    name: 'Bhubaneswar Central', city: 'Bhubaneswar', centerLat: 20.2961, centerLng: 85.8245, radiusKm: 8,
  } });
  const zone = await request(app).post('/admin/instant-visits/zones').set('Authorization', bearer(admin.token))
    .send({ source: 'LOCATION', locationId: location.id, baseFee: 499, platformCommission: 130 });
  expect(zone.status).toBeLessThan(300);
});

afterAll(async () => { await prisma.$disconnect(); });

describe('existing bookings', () => {
  it('keep working and are not given a number', async () => {
    const service = await prisma.serviceBooking.findUniqueOrThrow({ where: { id: process.env.LEGACY_SERVICE_ID! } });
    const doctor = await prisma.doctorBooking.findUniqueOrThrow({ where: { id: process.env.LEGACY_DOCTOR_ID! } });
    expect(service.bookingNumber).toBeNull();
    expect(doctor.bookingNumber).toBeNull();
    expect(Number(service.amount)).toBe(777);
    expect(service.status).toBe('COMPLETED');
    expect(doctor.completionOtp).toBe('9090');
  });

  it('keep showing the reference they always had', async () => {
    const id = process.env.LEGACY_SERVICE_ID!;
    expect(bookingReference({ id, bookingNumber: null })).toBe(id.slice(0, 8).toUpperCase());
    expect(await bookingReferenceById(id)).toBe(id.slice(0, 8).toUpperCase());
  });

  it('still show in the admin list, with no number', async () => {
    const res = await request(app).get('/admin/bookings').set('Authorization', bearer(admin.token));
    expect(res.status).toBe(200);
    const rows = JSON.stringify(res.body);
    expect(rows).toContain(process.env.LEGACY_SERVICE_ID!);
    expect(rows).toContain(process.env.LEGACY_DOCTOR_ID!);
  });
});

describe('new bookings', () => {
  let first: string;

  it('start at 1001 and go up one by one', async () => {
    const a = await book(patient);
    expect(a.status).toBe(201);
    first = a.body.data.id;
    const row = await prisma.serviceBooking.findUniqueOrThrow({ where: { id: first } });
    expect(row.bookingNumber).toBe(1001);
    expect(formatBookingNumber(row.bookingNumber!)).toBe('1001');
    expect(a.body.data.reference).toBe('1001');

    const other = await makePatient('Second Patient');
    const b = await book(other);
    expect(b.status).toBe(201);
    const next = await prisma.serviceBooking.findUniqueOrThrow({ where: { id: b.body.data.id } });
    expect(next.bookingNumber).toBe(1002);
  });

  it('one booking stored in two tables has one number, not two', async () => {
    const service = await prisma.serviceBooking.findUniqueOrThrow({ where: { id: first } });
    const mirror = await prisma.doctorBooking.findUniqueOrThrow({ where: { id: first } });
    expect(mirror.bookingNumber).toBe(service.bookingNumber);
  });

  it('every kind of booking gets a number from the same series', async () => {
    const service = await prisma.nursingService.create({ data: { name: 'Wound care' } as any });
    const nursing = await prisma.nursingRequest.create({ data: {
      patientId: patient.patientId, nursingServiceId: service.id, patientDetails: '{}', address: 'x',
      scheduledAt: FUTURE(), estimatedPrice: 100,
    } as any });
    const lab = await prisma.labTestBooking.create({ data: {
      patientId: patient.patientId, testPackage: 'CBC', scheduledAt: FUTURE(), sampleCollectionAddress: 'x', amount: 100,
    } as any });
    const pharmacy = await prisma.pharmacyOrder.create({ data: {
      patientId: patient.patientId, items: '[]', totalAmount: 100, deliveryAddress: 'x',
    } as any });
    const numbers = [nursing.bookingNumber, lab.bookingNumber, pharmacy.bookingNumber];
    expect(numbers.every((n) => typeof n === 'number' && n > 1002)).toBe(true);
    expect(new Set(numbers).size).toBe(3);
    expect(await bookingReferenceById(lab.id)).toBe(`${lab.bookingNumber}`);
  });
});

describe('uniqueness', () => {
  const tables = async () => {
    const rows = await prisma.$queryRaw<{ id: string; n: number }[]>`
      SELECT id, "bookingNumber" AS n FROM service_bookings WHERE "bookingNumber" IS NOT NULL
      UNION ALL SELECT id, "bookingNumber" FROM doctor_bookings WHERE "bookingNumber" IS NOT NULL
      UNION ALL SELECT id, "bookingNumber" FROM nursing_requests WHERE "bookingNumber" IS NOT NULL
      UNION ALL SELECT id, "bookingNumber" FROM lab_test_bookings WHERE "bookingNumber" IS NOT NULL
      UNION ALL SELECT id, "bookingNumber" FROM pharmacy_orders WHERE "bookingNumber" IS NOT NULL
      UNION ALL SELECT id, "bookingNumber" FROM ambulance_bookings WHERE "bookingNumber" IS NOT NULL`;
    return rows;
  };

  /** Every number belongs to exactly one booking, across every table. */
  const assertAllUnique = async () => {
    const owners = new Map<number, Set<string>>();
    for (const { id, n } of await tables()) owners.set(n, (owners.get(n) ?? new Set()).add(id));
    const shared = [...owners.entries()].filter(([, ids]) => ids.size > 1);
    expect(shared).toEqual([]);
    return owners.size;
  };

  it('holds for 500 bookings of different kinds created at the same instant', async () => {
    const before = await assertAllUnique();
    const made = await Promise.all(Array.from({ length: 500 }, (_, i) => {
      const common = { patientId: patient.patientId, scheduledAt: FUTURE() };
      if (i % 3 === 0) {
        return prisma.serviceBooking.create({ data: { ...common, serviceType: 'NURSE_VISIT', startLocationLat: 1, startLocationLng: 1, amount: 1 } });
      }
      if (i % 3 === 1) {
        return prisma.doctorBooking.create({ data: { ...common, consultationType: 'VIDEO', bookingMode: 'SPECIFIC', patientDetails: '{}', amount: 1 } as any });
      }
      return prisma.labTestBooking.create({ data: { ...common, testPackage: 'x', sampleCollectionAddress: 'x', amount: 1 } as any });
    }));
    const numbers = made.map((m) => m.bookingNumber!);
    expect(numbers.every(Number.isInteger)).toBe(true);
    expect(new Set(numbers).size).toBe(500);
    expect(await assertAllUnique()).toBe(before + 500);
  }, 120_000);

  it('holds for 25 patients booking through the API at the same instant', async () => {
    const patients = await Promise.all(Array.from({ length: 25 }, (_, i) => makePatient(`Rush ${i}`)));
    const results = await Promise.all(patients.map(book));
    expect(results.filter((r) => r.status !== 201).map((r) => `${r.status}: ${r.body.message}`)).toEqual([]);
    const ids = results.map((r) => r.body.data.id);
    const rows = await prisma.serviceBooking.findMany({ where: { id: { in: ids } } });
    expect(new Set(rows.map((r) => r.bookingNumber)).size).toBe(25);
    for (const row of rows) {
      const mirror = await prisma.doctorBooking.findUniqueOrThrow({ where: { id: row.id } });
      expect(mirror.bookingNumber).toBe(row.bookingNumber);
    }
    await assertAllUnique();
  }, 120_000);

  it('a retried booking keeps its number, and does not take another', async () => {
    const who = await makePatient('Retry');
    const quote = await request(app).get('/instant-visits/quote').query(NEAR).set('Authorization', bearer(who.token));
    const amount = quote.body.data.total ?? quote.body.data.price?.amount ?? quote.body.data.amount;
    const body = {
      lat: NEAR.lat, lng: NEAR.lng, address: 'Plot 12, Saheed Nagar, Bhubaneswar, 751007', symptoms: ['Fever'],
      patientName: 'Retry', patientPhone: '+919876543210', patientAge: 34, patientGender: 'female', concern: 'x',
      expectedAmount: amount, paymentMethod: 'COD', idempotencyKey: `test-${crypto.randomUUID()}`,
    };
    const post = () => request(app).post('/instant-visits').set('Authorization', bearer(who.token)).send(body);
    const [a, b, c] = await Promise.all([post(), post(), post()]);
    const ids = new Set([a, b, c].filter((r) => r.status === 201).map((r) => r.body.data.id));
    expect(ids.size).toBe(1);
    expect(await prisma.serviceBooking.count({ where: { patientId: who.patientId } })).toBe(1);
  }, 60_000);

  it('the database refuses a duplicate, even if code tries to write one', async () => {
    const taken = await prisma.serviceBooking.findFirstOrThrow({ where: { bookingNumber: { not: null } } });
    const attempt = prisma.serviceBooking.create({ data: {
      patientId: patient.patientId, serviceType: 'NURSE_VISIT', scheduledAt: FUTURE(), startLocationLat: 1, startLocationLng: 1,
      amount: 1, bookingNumber: taken.bookingNumber,
    } });
    await expect(attempt).rejects.toMatchObject({ code: 'P2002' });
    await expect(prisma.$executeRawUnsafe(
      `UPDATE service_bookings SET "bookingNumber" = ${taken.bookingNumber} WHERE id = '${process.env.LEGACY_SERVICE_ID}'`,
    )).rejects.toThrow(/already exists/i);
  });

  it('a booking that fails never lets its number be reused', async () => {
    const before = await prisma.$queryRaw<{ n: bigint }[]>`SELECT last_value AS n FROM booking_number_seq`;
    await expect(prisma.$transaction(async (tx) => {
      await tx.serviceBooking.create({ data: {
        patientId: patient.patientId, serviceType: 'NURSE_VISIT', scheduledAt: FUTURE(), startLocationLat: 1, startLocationLng: 1, amount: 1,
      } });
      throw new Error('payment failed');
    })).rejects.toThrow('payment failed');
    const next = await prisma.serviceBooking.create({ data: {
      patientId: patient.patientId, serviceType: 'NURSE_VISIT', scheduledAt: FUTURE(), startLocationLat: 1, startLocationLng: 1, amount: 1,
    } });
    expect(next.bookingNumber!).toBeGreaterThan(Number(before[0].n) + 1);
    await assertAllUnique();
  });

  it('a number is never lower than 1001, and the series cannot wrap around', async () => {
    const [seq] = await prisma.$queryRaw<{ min: bigint; cycle: boolean }[]>`
      SELECT min_value AS min, cycle FROM pg_sequences WHERE sequencename = 'booking_number_seq'`;
    expect(Number(seq.min)).toBe(1001);
    expect(seq.cycle).toBe(false);
  });
});

describe('the number reaches everyone who looks at the booking', () => {
  it('admin, doctor and patient all see the same one', async () => {
    const doctor = await makeDoctor('Dr. Same');
    const who = await makePatient('Same');
    const booking = await doctorBooking(who, doctor);
    const number = booking.bookingNumber!;
    expect(number).toBeGreaterThan(1000);

    const adminList = await request(app).get('/admin/bookings').set('Authorization', bearer(admin.token));
    const adminRows: any[] = adminList.body.data?.bookings ?? adminList.body.data ?? [];
    expect(adminRows.find((b) => b.id === booking.id)?.bookingNumber).toBe(number);

    const current = await asDoctor(doctor, 'get', '/bookings/current');
    expect(current.status).toBe(200);
    expect(JSON.stringify(current.body)).toContain(`"bookingNumber":${number}`);

    const detail = await asDoctor(doctor, 'get', `/bookings/${booking.id}`);
    expect(detail.status).toBe(200);
    expect(JSON.stringify(detail.body)).toContain(`"bookingNumber":${number}`);

    const mine = await request(app).get('/doctor/bookings/me').set('Authorization', bearer(who.token));
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).toContain(`"bookingNumber":${number}`);
  });

  it('a booking in the main bookings list shows it to the patient and admin too', async () => {
    const who = await makePatient('Listed');
    const made = await book(who);
    expect(made.status).toBe(201);
    const number = made.body.data.bookingNumber;
    expect(number).toBeGreaterThan(1000);

    const mine = await request(app).get('/bookings').set('Authorization', bearer(who.token));
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).toContain(`"bookingNumber":${number}`);

    const one = await request(app).get(`/bookings/${made.body.data.id}`).set('Authorization', bearer(who.token));
    expect(one.status).toBe(200);
    expect(JSON.stringify(one.body)).toContain(`"bookingNumber":${number}`);


    // Admin can look it up by the number they are told, typed any of these ways.
    for (const q of [`${number}`, `#${number}`]) {
      const found = await request(app).get('/admin/instant-visits').query({ q }).set('Authorization', bearer(admin.token));
      expect(found.status).toBe(200);
      expect(found.body.data.visits.map((v: any) => v.id)).toEqual([made.body.data.id]);
      expect(found.body.data.visits[0].reference).toBe(`${number}`);
    }
  });
});

describe('a whole booking, from patient to doctor to admin', () => {
  it('keeps one number all the way through, and closes without an OTP', async () => {
    const doctor = await makeDoctor('Dr. Journey');
    await prisma.doctorProfile.update({ where: { id: doctor.doctorId }, data: { consultationVideo: true } as any });
    const who = await makePatient('Journey');

    // The patient books through the main bookings API.
    const created = await request(app).post('/bookings').set('Authorization', bearer(who.token)).send({
      serviceType: 'DOCTOR_VISIT', scheduledAt: FUTURE().toISOString(), startLocationLat: NEAR.lat, startLocationLng: NEAR.lng,
      staffId: doctor.staffId, paymentMethod: 'COD', idempotencyKey: `journey-${crypto.randomUUID()}`,
      notes: JSON.stringify({ consultationMode: 'VIDEO', patientName: 'Journey', patientPhone: '+919876543210', patientAge: 30, patientGender: 'female', concern: 'Cough' }),
    });
    expect(created.status).toBeLessThan(300);
    const id = created.body.data.booking.id;
    const number = created.body.data.booking.bookingNumber;
    expect(number).toBeGreaterThan(1000);

    // One booking, two tables, one number.
    const mirror = await prisma.doctorBooking.findUniqueOrThrow({ where: { id } });
    expect(mirror.bookingNumber).toBe(number);
    expect(mirror.consultationType).toBe('VIDEO');
    expect(await prisma.serviceBooking.count({ where: { bookingNumber: number } })).toBe(1);
    expect(await prisma.doctorBooking.count({ where: { bookingNumber: number } })).toBe(1);

    // The doctor sees it, accepts and starts it.
    const incoming = await asDoctor(doctor, 'get', '/bookings/current');
    expect(JSON.stringify(incoming.body)).toContain(`"id":"${id}","bookingNumber":${number}`);
    expect((await asDoctor(doctor, 'patch', `/bookings/${id}/approve`).send({})).status).toBe(200);
    expect((await asDoctor(doctor, 'post', `/bookings/${id}/start`).send({})).status).toBe(200);
    expect((await prisma.doctorBooking.findUniqueOrThrow({ where: { id } })).status).toBe('IN_PROGRESS');

    // Paid, then closed with no OTP. It completes for the patient too.
    await prisma.doctorBooking.update({ where: { id }, data: { isPaid: true, paymentStatus: 'PAID' } });
    await prisma.serviceBooking.update({ where: { id }, data: { isPaid: true, paymentStatus: 'PAID' } });
    expect((await asDoctor(doctor, 'post', `/bookings/${id}/close`).send({})).status).toBe(200);
    const done = await prisma.serviceBooking.findUniqueOrThrow({ where: { id } });
    expect(done.status).toBe('COMPLETED');
    expect(done.bookingNumber).toBe(number);

    // Everyone still sees the same number afterwards.
    const adminList = await request(app).get('/admin/bookings').set('Authorization', bearer(admin.token));
    expect(JSON.stringify(adminList.body)).toContain(`"bookingNumber":${number}`);
    const history = await asDoctor(doctor, 'get', '/bookings/history');
    expect(JSON.stringify(history.body)).toContain(`"bookingNumber":${number}`);
    const mine = await request(app).get(`/bookings/${id}`).set('Authorization', bearer(who.token));
    expect(mine.body.data.booking.bookingNumber).toBe(number);
  }, 60_000);
});

describe('the internal id still runs everything', () => {
  it('a booking is found and acted on by its internal id, never its number', async () => {
    const who = await makePatient('Internal');
    const made = await book(who);
    const { id, bookingNumber: number } = made.body.data;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    const byId = await request(app).get(`/bookings/${id}`).set('Authorization', bearer(who.token));
    expect(byId.status).toBe(200);
    expect(byId.body.data.booking.id).toBe(id);
    // The number is for people: it is not an address for the booking.
    const byNumber = await request(app).get(`/bookings/${number}`).set('Authorization', bearer(who.token));
    expect(byNumber.status).toBeGreaterThanOrEqual(400);
  });

  it('accepting and closing use the internal id, with the number unchanged', async () => {
    const doctor = await makeDoctor('Dr. Internal');
    const who = await makePatient('Internal 2');
    const booking = await doctorBooking(who, doctor);
    expect((await asDoctor(doctor, 'patch', `/bookings/${booking.bookingNumber}/approve`).send({})).status).toBe(400);
    expect((await asDoctor(doctor, 'patch', `/bookings/${booking.id}/approve`).send({})).status).toBe(200);
    const after = await prisma.doctorBooking.findUniqueOrThrow({ where: { id: booking.id } });
    expect(after.status).toBe('ACCEPTED');
    expect(after.bookingNumber).toBe(booking.bookingNumber);
  });

  it('a typed number is turned into the internal id; anything else is kept', async () => {
    const doctor = await makeDoctor('Dr. Typed');
    const who = await makePatient('Typed');
    const booking = await doctorBooking(who, doctor);
    expect(await bookingIdFromTyped(String(booking.bookingNumber))).toBe(booking.id);
    expect(await bookingIdFromTyped(`#${booking.bookingNumber}`)).toBe(booking.id);
    expect(await bookingIdFromTyped(booking.id)).toBe(booking.id);
    expect(await bookingIdFromTyped('999999')).toBe('999999');
    expect(await bookingIdFromTyped('BKG-2026-1092')).toBe('BKG-2026-1092');
    expect(bookingNumberFrom(booking.id)).toBeNull();
  });

  it('a ticket made with a typed number links to the real booking', async () => {
    const doctor = await makeDoctor('Dr. Ticket');
    const who = await makePatient('Ticket');
    const booking = await doctorBooking(who, doctor);
    const { TicketsService } = await import('../../src/modules/tickets/tickets.service');
    const created: any = await TicketsService.createTicket(who.userId, {
      subject: 'About my booking', description: 'Please check this booking', bookingId: String(booking.bookingNumber),
    } as any);
    const ticket = created.ticket ?? created;
    expect(ticket.bookingId).toBe(booking.id);
    const mine = await TicketsService.getMyTicketById(who.userId, ticket.id);
    expect(mine.bookingReference).toBe(String(booking.bookingNumber));
  });
});

describe('references shown outside the booking itself', () => {
  it('names a new booking by its number and an old one by its short id', async () => {
    const who = await makePatient('Refs');
    const doctor = await makeDoctor('Dr. Refs');
    const fresh = await doctorBooking(who, doctor);
    const legacy = process.env.LEGACY_SERVICE_ID!;
    const refs = await bookingReferencesFor([fresh.id, legacy, null, fresh.id]);
    expect(refs.get(fresh.id)).toBe(String(fresh.bookingNumber));
    expect(refs.get(legacy)).toBe(legacy.slice(0, 8).toUpperCase());
    expect(refs.size).toBe(2);
  });

  it('wallet history carries the number, and keeps the internal id', async () => {
    const who = await makePatient('Wallet Ref');
    const doctor = await makeDoctor('Dr. Wallet');
    const booking = await doctorBooking(who, doctor);
    const { PatientWalletService } = await import('../../src/modules/patientWallet/patient-wallet.service');
    const wallet = await PatientWalletService.getOrCreateWallet(who.userId);
    await prisma.patientWalletTransaction.create({ data: {
      walletId: wallet.id, type: 'REFUND', bucket: 'REFUND', status: 'COMPLETED', isCredit: true, amount: 10,
      title: 'Refund', bookingId: booking.id, reference: `ref-${crypto.randomUUID()}`,
    } as any });
    const { transactions } = await PatientWalletService.listTransactions(who.userId);
    expect(transactions[0].bookingId).toBe(booking.id);
    expect(transactions[0].bookingReference).toBe(String(booking.bookingNumber));
  });
});

describe('closing a booking', () => {
  let doctor: Doctor;
  let who: Patient;
  beforeAll(async () => { doctor = await makeDoctor('Dr. Close'); who = await makePatient('Close'); });

  const earnings = (bookingId: string) => prisma.walletTransaction.findMany({ where: { reference: { contains: bookingId } } });

  it('a video consultation closes with no OTP, and pays the doctor exactly once', async () => {
    const booking = await doctorBooking(who, doctor, { status: 'IN_PROGRESS' });
    const res = await asDoctor(doctor, 'post', `/bookings/${booking.id}/close`).send({});
    expect(res.status).toBe(200);
    expect((await prisma.doctorBooking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('COMPLETED');
    expect(await earnings(booking.id)).toHaveLength(1);

    const again = await asDoctor(doctor, 'post', `/bookings/${booking.id}/close`).send({});
    expect(again.status).toBe(200);
    expect(await earnings(booking.id)).toHaveLength(1);
  });

  it('a video consultation that never began cannot be closed and paid', async () => {
    const booking = await doctorBooking(who, doctor, { status: 'ACCEPTED' });
    const res = await asDoctor(doctor, 'post', `/bookings/${booking.id}/close`).send({});
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Start the video consultation/);
    expect(await earnings(booking.id)).toHaveLength(0);
  });

  it('a video call that was answered can be closed even if the status stayed accepted', async () => {
    const booking = await doctorBooking(who, doctor, { status: 'ACCEPTED' });
    await prisma.doctorBookingTimeline.create({ data: { bookingId: booking.id, status: 'CALL_ONGOING' } as any });
    expect((await asDoctor(doctor, 'post', `/bookings/${booking.id}/close`).send({})).status).toBe(200);
  });

  it('a pending or unpaid video consultation still cannot be closed', async () => {
    const pending = await doctorBooking(who, doctor, { status: 'PENDING' });
    expect((await asDoctor(doctor, 'post', `/bookings/${pending.id}/close`).send({})).status).toBe(400);
    const unpaid = await doctorBooking(who, doctor, { status: 'IN_PROGRESS', isPaid: false, paymentStatus: 'UNPAID' });
    expect((await asDoctor(doctor, 'post', `/bookings/${unpaid.id}/close`).send({})).status).toBe(400);
  });

  it('another doctor cannot close it', async () => {
    const booking = await doctorBooking(who, doctor, { status: 'IN_PROGRESS' });
    const stranger = await makeDoctor('Dr. Stranger');
    expect((await asDoctor(stranger, 'post', `/bookings/${booking.id}/close`).send({})).status).toBe(400);
    expect((await prisma.doctorBooking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('IN_PROGRESS');
  });

  it('a home visit still needs the right OTP', async () => {
    const booking = await doctorBooking(who, doctor, { status: 'IN_PROGRESS', consultationType: 'HOME_VISIT' });
    const none = await asDoctor(doctor, 'post', `/bookings/${booking.id}/close`).send({});
    expect(none.status).toBe(400);
    expect(none.body.message).toMatch(/OTP/);
    expect((await asDoctor(doctor, 'post', `/bookings/${booking.id}/close`).send({ otp: '0000' })).status).toBe(400);
    expect(await earnings(booking.id)).toHaveLength(0);
    expect((await asDoctor(doctor, 'post', `/bookings/${booking.id}/close`).send({ otp: '4821' })).status).toBe(200);
    expect(await earnings(booking.id)).toHaveLength(1);
  });

  it('an older app can still use the OTP route for a video consultation', async () => {
    const booking = await doctorBooking(who, doctor, { status: 'IN_PROGRESS' });
    expect((await asDoctor(doctor, 'post', `/bookings/${booking.id}/close/request-otp`).send({})).status).toBe(200);
    expect((await asDoctor(doctor, 'post', `/bookings/${booking.id}/close`).send({ otp: '1111' })).status).toBe(200);
  });
});

describe('accepting while another visit is ongoing', () => {
  it('is allowed, however many are under way', async () => {
    const doctor = await makeDoctor('Dr. Busy');
    const who = await makePatient('Busy');
    await doctorBooking(who, doctor, { status: 'IN_PROGRESS' });
    await doctorBooking(who, doctor, { status: 'ON_THE_WAY', consultationType: 'HOME_VISIT' });
    const next = await doctorBooking(who, doctor, { status: 'PENDING' });
    const res = await asDoctor(doctor, 'patch', `/bookings/${next.id}/approve`).send({});
    expect(res.status).toBe(200);
    expect((await prisma.doctorBooking.findUniqueOrThrow({ where: { id: next.id } })).status).toBe('ACCEPTED');
  });

  it('starting a second visit before finishing the first is still held back', async () => {
    const doctor = await makeDoctor('Dr. One At A Time');
    const who = await makePatient('Start');
    await doctorBooking(who, doctor, { status: 'IN_PROGRESS' });
    const next = await doctorBooking(who, doctor, { status: 'ACCEPTED' });
    const res = await asDoctor(doctor, 'post', `/bookings/${next.id}/start`).send({});
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Finish your current visit/);
  });

  it('an expired request still cannot be accepted', async () => {
    const doctor = await makeDoctor('Dr. Late');
    const who = await makePatient('Late');
    const old = await doctorBooking(who, doctor, { status: 'PENDING', scheduledAt: new Date(Date.now() - 60_000) });
    expect((await asDoctor(doctor, 'patch', `/bookings/${old.id}/approve`).send({})).status).toBe(400);
  });
});
