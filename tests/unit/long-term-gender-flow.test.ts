/**
 * End to end through the service layer, on an in-memory database: a long-term
 * booking over chosen weekdays with a provider gender preference is quoted,
 * created (server-priced, filed on its care days), broadcast only to
 * providers of that gender, accepted by one, and refused to the other gender
 * on every accept path and in the providers' own request lists.
 */

// ─── In-memory database ──────────────────────────────────────────────────────

type Row = Record<string, any>;
const db: { bookings: Row[]; staff: Row[]; sessions: Row[]; locks: Row[] } = { bookings: [], staff: [], sessions: [], locks: [] };

const service = {
  id: '11111111-1111-4111-8111-111111111111',
  type: 'LONG_TERM',
  isActive: true,
  basePrice: 30000,
  perDayPrice: 1200,
  strikeBasePrice: null,
  strikePerDayPrice: null,
  workingDays: [] as number[],
  timeSlots: [{ start: '06:00', end: '22:00' }],
  slotMinutes: 60,
  minNoticeMinutes: 0,
  carePlans: [{ id: 'plan-30', name: '30 Days', durationDays: 30, price: 30000, strikePrice: null, sessionCount: null, isActive: true }],
};
const SHIFT_ID = '22222222-2222-4222-8222-222222222222';
const shifts = [{ id: SHIFT_ID, name: '24 Hours', description: null, startTime: '08:00', hours: 24, pricingMode: 'MULTIPLIER', value: 1.5, displayOrder: 1, nursingServiceIds: [], isActive: true }];

/** A small Prisma `where` evaluator: equality, null, in, not, OR/AND, insensitive equals, date ranges. Relations are ignored. */
function matches(row: Row, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === 'OR') return (cond as any[]).some((c) => matches(row, c));
    if (key === 'AND') return (cond as any[]).every((c) => matches(row, c));
    const v = row[key];
    if (cond === null) return v == null;
    if (cond instanceof Date) return +v === +cond;
    if (typeof cond !== 'object') return v === cond;
    if (!(key in row) && !('equals' in cond) && !('in' in cond)) return true; // relation filter: not modelled
    if ('equals' in cond) {
      return cond.mode === 'insensitive'
        ? typeof v === 'string' && v.toLowerCase() === String(cond.equals).toLowerCase()
        : v === cond.equals;
    }
    if ('in' in cond) return cond.in.includes(v);
    if ('not' in cond) return cond.not === null ? v != null : v !== cond.not;
    if ('gte' in cond) return +new Date(v) >= +new Date(cond.gte);
    if ('lt' in cond) return +new Date(v) < +new Date(cond.lt);
    return true;
  });
}
const byUnique = (rows: Row[], where: any) =>
  rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null;
const withPatient = (b: Row | null) => (b ? { ...b, patient: { id: b.patientId, userId: 'patient-user', user: { name: 'Pat', phone: '9000000000' } }, paymentSplits: [] } : null);

const mockPrisma: any = {
  patientProfile: { findUnique: jest.fn(async () => ({ id: 'patient-1', userId: 'patient-user' })) },
  nursingService: { findUnique: jest.fn(async () => service) },
  serviceShift: { findMany: jest.fn(async () => shifts) },
  bookingSlotLock: { findMany: jest.fn(async () => db.locks) },
  carePlan: { findUnique: jest.fn(async () => null) },
  attendanceSession: { createMany: jest.fn(async ({ data }: any) => { db.sessions.push(...data); return { count: data.length }; }) },
  bookingPaymentSplit: { count: jest.fn(async () => 0) },
  nursingRequest: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  serviceBooking: {
    findUnique: jest.fn(async ({ where }: any) => withPatient(byUnique(db.bookings, where))),
    findMany: jest.fn(async ({ where }: any) => db.bookings.filter((b) => matches(b, where)).map(withPatient)),
    count: jest.fn(async ({ where }: any) => db.bookings.filter((b) => matches(b, where)).length),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `booking-${db.bookings.length + 1}`, bookingNumber: 1001 + db.bookings.length, createdAt: new Date(), ...data };
      db.bookings.push(row);
      return withPatient(row);
    }),
    update: jest.fn(async ({ where, data }: any) => withPatient(Object.assign(byUnique(db.bookings, where)!, data))),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = db.bookings.filter((b) => matches(b, where));
      hit.forEach((b) => Object.assign(b, data));
      return { count: hit.length };
    }),
  },
  staffProfile: {
    findUnique: jest.fn(async ({ where }: any) => byUnique(db.staff, where)),
    findMany: jest.fn(async ({ where }: any) => db.staff.filter((s) => matches(s, where))),
  },
  $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
};

jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }, logAudit: jest.fn() }));
jest.mock('../../src/utils/redis', () => ({ __esModule: true, default: { incr: jest.fn(), rpush: jest.fn(), expire: jest.fn(), set: jest.fn(), get: jest.fn(), del: jest.fn(), on: jest.fn() }, isRedisReady: () => false }));
const mockPush = jest.fn(async () => undefined);
jest.mock('../../src/utils/push-notification', () => ({ PushNotificationService: { sendBookingToUser: (...a: unknown[]) => (mockPush as any)(...a), sendToUser: jest.fn(async () => undefined) } }));
const mockEmit = jest.fn();
jest.mock('../../src/config/socket', () => ({ getIO: () => ({ to: (room: string) => ({ emit: (...a: unknown[]) => mockEmit(room, ...a) }) }) }));
jest.mock('../../src/modules/instant-visit/instant-visit.service', () => ({
  InstantVisitService: { isInstant: jest.fn(async () => false) },
  instantTags: jest.fn(async () => new Map()),
}));
jest.mock('../../src/modules/locations/serviceability.service', () => ({ __esModule: true, default: { assertServiceable: jest.fn() } }));
jest.mock('../../src/modules/locations/location-pricing.service', () => {
  const actual = jest.requireActual('../../src/modules/locations/location-pricing.service');
  return { ...actual, resolveServiceArea: jest.fn(async () => null) };
});
jest.mock('../../src/utils/duration-discount.util', () => ({ applyDurationDiscount: jest.fn(async ({ total }: any) => ({ total, discount: null })) }));
jest.mock('../../src/modules/providers/provider-status', () => ({
  assertProviderAvailableForBookingRequest: jest.fn(), assertTakingNewWork: jest.fn(), signInRefusal: jest.fn(),
}));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks', () => ({ onBookingCreated: jest.fn() }));
jest.mock('../../src/modules/crm/lead-capture.service', () => ({ onBookingCreated: jest.fn(), onBookingCancelled: jest.fn() }));
jest.mock('../../src/utils/booking-sync.util', () => ({ syncBookingStatus: jest.fn(), syncBookingSchedule: jest.fn(), releaseBooking: jest.fn() }));
jest.mock('../../src/utils/patient-service-notify', () => ({ notifyPatientServiceUpdate: jest.fn() }));
jest.mock('../../src/modules/settings/emergency-safety-check', () => ({ enforceEmergencySafetyOnBooking: jest.fn(async (d: any) => d.notes) }));
jest.mock('../../src/modules/bookings/booking-payment.service', () => ({ BookingPaymentService: {
  normaliseSplits: jest.fn(({ amount }) => [{ method: 'CASH', amount }]),
  validate: jest.fn(), applySplits: jest.fn(async () => ({ walletPaid: 0 })),
  summarise: jest.fn(() => ({ walletAmount: 0, isPaid: false, paymentStatus: 'UNPAID', paymentMethod: 'CASH' })),
} }));

import { BookingsService } from '../../src/modules/bookings/bookings.service';
import { broadcastNewBooking } from '../../src/utils/booking-broadcast.util';
import { quoteLongTerm } from '../../src/modules/nursing/long-term-quote';
import { handleStaffAcceptDispatch } from '../../src/modules/tracking/dispatch.service';

// Monday 16 Nov 2026, 10:00 IST.
const NOW = new Date('2026-11-16T04:30:00.000Z');
const LAT = 12.91;
const LNG = 77.67;
const staff = (id: string, gender: string | null) => ({
  id: `staff-${id}`, userId: `user-${id}`, staffType: 'NURSE', gender, verificationStatus: 'APPROVED', isOnline: true,
  isPublished: true, latitude: LAT + 0.01, longitude: LNG, serviceRadiusKm: 15, radiusLockedByAdmin: true,
  user: { name: `Nurse ${id}`, phone: `90000${id.length}` },
});

const schedule = { startDate: '2026-11-23', endDate: '2026-12-04', weekdays: [1, 2, 3, 4, 5] };
const book = (over: { amount?: number; notes?: Record<string, unknown>; idempotencyKey?: string } = {}) =>
  BookingsService.createBooking('patient-user', {
    serviceType: 'NURSE_VISIT',
    amount: over.amount ?? 18_000,
    paymentMethod: 'CASH',
    startLocationLat: LAT,
    startLocationLng: LNG,
    // What an app would send; the server files the booking on its own first care day.
    scheduledAt: '2026-11-23T02:30:00.000Z',
    idempotencyKey: over.idempotencyKey,
    notes: JSON.stringify({
      serviceId: service.id,
      serviceName: 'Long-Term Nursing',
      patientName: 'Pat',
      pricing: 'CARE_QUOTE_V1',
      shiftId: SHIFT_ID,
      nurseCount: 1,
      longTermSchedule: schedule,
      staffGenderPreference: 'Female',
      ...over.notes,
    }),
  });

beforeAll(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask'] });
});
afterAll(() => jest.useRealTimers());
beforeEach(() => {
  db.bookings = [];
  db.sessions = [];
  db.locks = [];
  db.staff = [staff('f', 'Female'), staff('m', 'MALE'), staff('u', null)];
  mockPush.mockClear();
  mockEmit.mockClear();
  mockPrisma.serviceBooking.create.mockClear();
});

describe('long-term booking with a provider gender preference — full flow', () => {
  test('quote → create → female-only broadcast → female accepts, male refused', async () => {
    // 1. Quote: Mon–Fri 23 Nov–4 Dec is 10 care days at ₹1200, ×1.5 for the 24-hour shift.
    const quote = await quoteLongTerm({ nursingServiceId: service.id, shiftId: SHIFT_ID, schedule });
    expect(quote.schedule.careDays).toBe(10);
    expect(quote.total).toBe(18_000);

    // 2. Create: priced and expanded by the server.
    const booking: any = await book({ idempotencyKey: 'checkout-1' });
    expect(booking.staffGenderPreference).toBe('FEMALE');
    expect(Number(booking.amount)).toBe(18_000);
    expect(new Date(booking.scheduledAt).toISOString()).toBe('2026-11-23T02:30:00.000Z');
    const notes = JSON.parse(booking.notes);
    expect(notes.visitDates).toHaveLength(10);
    expect(notes.visitDates).not.toContain('2026-11-28T02:30:00.000Z'); // Saturday off
    expect(notes).toMatchObject({
      durationDays: 10, startDate: '2026-11-23', endDate: '2026-12-04', staffGenderPreference: 'FEMALE',
      longTermSchedule: { weekdays: [1, 2, 3, 4, 5], weekdaysLabel: 'Mon–Fri', careDays: 10, spanDays: 12, startTime: '08:00' },
    });
    // One attendance session per care day, on the care days.
    expect(db.sessions).toHaveLength(10);
    expect(db.sessions.map((s) => s.date.toISOString())).toEqual(notes.visitDates);

    // 3. Retry of the same checkout returns the same booking, nothing new.
    const retry: any = await book({ idempotencyKey: 'checkout-1' });
    expect(retry.id).toBe(booking.id);
    expect(db.bookings).toHaveLength(1);

    // 4. Broadcast reaches the female nurse only.
    mockPush.mockClear();
    const reached = await broadcastNewBooking({ id: booking.id, serviceType: 'NURSE_VISIT', startLocationLat: LAT, startLocationLng: LNG });
    expect(reached).toBe(1);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect((mockPush.mock.calls[0] as unknown[])[0]).toBe('user-f');

    // 5. The male nurse — and one with no gender on file — cannot accept.
    await expect(BookingsService.acceptBooking('user-m', booking.id)).rejects.toMatchObject({ code: 'STAFF_GENDER_MISMATCH', statusCode: 409 });
    await expect(BookingsService.acceptBooking('user-u', booking.id)).rejects.toMatchObject({ code: 'STAFF_GENDER_MISMATCH' });
    // The socket dispatch accept refuses too.
    const viaSocket = await handleStaffAcceptDispatch('user-m', booking.id);
    expect(viaSocket.success).toBe(false);
    expect(viaSocket.message).toMatch(/female provider/);
    expect(db.bookings[0].staffId ?? null).toBeNull();

    // 6. The female nurse accepts.
    const accepted: any = await BookingsService.acceptBooking('user-f', booking.id);
    expect(accepted.staffId).toBe('staff-f');
    expect(accepted.status).toBe('ACCEPTED');
  });

  test("a male preference reaches only male providers", async () => {
    const booking: any = await book({ notes: { staffGenderPreference: 'MALE' } });
    expect(booking.staffGenderPreference).toBe('MALE');
    await broadcastNewBooking({ id: booking.id, serviceType: 'NURSE_VISIT', startLocationLat: LAT, startLocationLng: LNG });
    // The create path's own broadcast and this one: both to the male nurse only.
    expect(new Set(mockPush.mock.calls.map((c) => (c as unknown[])[0]))).toEqual(new Set(['user-m']));
    await expect(BookingsService.acceptBooking('user-f', booking.id)).rejects.toMatchObject({ code: 'STAFF_GENDER_MISMATCH' });
  });

  test('the createBooking broadcast itself is gender-filtered', async () => {
    await book();
    // The create path fires its broadcast without awaiting it.
    for (let i = 0; i < 20 && mockPush.mock.calls.length === 0; i++) await new Promise((r) => setImmediate(r));
    expect(mockPush.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['user-f']);
  });
});

describe('long-term booking edge cases', () => {
  test('the gender preference is required', async () => {
    await expect(book({ notes: { staffGenderPreference: undefined } })).rejects.toThrow(/male or female provider/);
    await expect(book({ notes: { staffGenderPreference: 'Other' } })).rejects.toThrow(/male or female provider/);
    expect(db.bookings).toHaveLength(0);
  });

  test('a total the patient was not quoted is refused with the current quote', async () => {
    let error: any;
    try { await book({ amount: 12_000 }); } catch (e) { error = e; }
    expect(error?.code).toBe('PRICE_CHANGED');
    expect(error.details.quote.total).toBe(18_000);
    expect(error.details.quote.schedule.careDays).toBe(10);
    expect(db.bookings).toHaveLength(0);
  });

  test('end date before start, no weekdays, and a range with no matching day', async () => {
    await expect(book({ notes: { longTermSchedule: { ...schedule, endDate: '2026-11-20' } } })).rejects.toThrow(/end date is before/);
    await expect(book({ notes: { longTermSchedule: { ...schedule, weekdays: [] } } })).rejects.toThrow(/at least one day/);
    await expect(book({ notes: { longTermSchedule: { startDate: '2026-11-21', endDate: '2026-11-22', weekdays: [1, 2, 3, 4, 5] } } }))
      .rejects.toThrow(/None of the chosen days/);
    await expect(book({ notes: { longTermSchedule: { startDate: 'soon' } } })).rejects.toThrow(/incomplete/);
    expect(db.bookings).toHaveLength(0);
  });

  test('a closed care day is refused; a closed day off is not', async () => {
    db.locks = [{ id: 'l1', scope: 'ALL', serviceType: null, nursingServiceId: null, staffProfileId: null,
      fromDate: '2026-11-26', toDate: '2026-11-26', startTime: null, endTime: null, reason: 'Holiday', isActive: true }];
    await expect(book()).rejects.toMatchObject({ code: 'SLOT_LOCKED' });
    db.locks = [{ ...db.locks[0], fromDate: '2026-11-28', toDate: '2026-11-29' }];
    const ok: any = await book();
    expect(JSON.parse(ok.notes).durationDays).toBe(10);
  });

  test("a patient-named provider of the other gender is refused", async () => {
    await expect(BookingsService.createBooking('patient-user', {
      serviceType: 'NURSE_VISIT', amount: 18_000, paymentMethod: 'CASH', startLocationLat: LAT, startLocationLng: LNG,
      scheduledAt: '2026-11-23T02:30:00.000Z', staffId: 'staff-m',
      notes: JSON.stringify({ serviceId: service.id, shiftId: SHIFT_ID, longTermSchedule: schedule, staffGenderPreference: 'FEMALE' }),
    })).rejects.toThrow(/asked for a female provider/);
  });
});

describe("providers' own request lists", () => {
  test('nearby requests hide a booking for the other gender', async () => {
    const booking: any = await book();
    const female = await BookingsService.getNearbyBookings('user-f');
    const male = await BookingsService.getNearbyBookings('user-m');
    // getNearbyBookings serves caretakers/physios; nurses use the partner list.
    expect(female.requests).toEqual([]);
    expect(male.requests).toEqual([]);
    db.staff = db.staff.map((s) => ({ ...s, staffType: 'CARETAKER' }));
    db.bookings[0].serviceType = 'CARETAKER';
    expect((await BookingsService.getNearbyBookings('user-f')).requests.map((r: any) => r.id)).toEqual([booking.id]);
    expect((await BookingsService.getNearbyBookings('user-m')).requests).toEqual([]);
    expect((await BookingsService.getNearbyBookings('user-u')).requests).toEqual([]);
  });
});

describe('nurse app request list and accept (partner API)', () => {
  // Loaded lazily: the partner service pulls in more of the app.
  const partner = () => require('../../src/modules/partner/nurse/partner-nurse.service').PartnerNurseService;

  test('a female-preference booking is listed for the female nurse only, and only she can accept it', async () => {
    const booking: any = await book();
    const near = async (id: string) =>
      (await partner().getNearbyRequests(`staff-${id}`, { latitude: LAT, longitude: LNG })).requests.map((r: any) => r.id);
    expect(await near('f')).toEqual([booking.id]);
    expect(await near('m')).toEqual([]);
    expect(await near('u')).toEqual([]);

    const listed = (await partner().getNearbyRequests('staff-f', { latitude: LAT, longitude: LNG })).requests[0];
    expect(listed).toMatchObject({
      staffGenderPreference: 'FEMALE',
      startDate: '2026-11-23',
      endDate: '2026-12-04',
      totalVisits: 10,
      careSchedule: { weekdays: [1, 2, 3, 4, 5], weekdaysLabel: 'Mon–Fri', careDays: 10 },
    });

    await expect(partner().acceptRequest('staff-m', booking.id)).rejects.toMatchObject({ code: 'STAFF_GENDER_MISMATCH' });
    expect(db.bookings[0].staffId ?? null).toBeNull();
    const taken = await partner().acceptRequest('staff-f', booking.id);
    expect(taken.staffId).toBe('staff-f');
  });
});
