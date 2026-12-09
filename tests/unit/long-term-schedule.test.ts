/**
 * Long-term care booked over a date range on chosen weekdays: the pure
 * planner, the server quote, and the provider gender rule.
 */
const service = {
  id: 'svc-lt',
  type: 'LONG_TERM',
  isActive: true,
  basePrice: 30000,
  perDayPrice: 1200,
  strikeBasePrice: null,
  strikePerDayPrice: null,
  workingDays: [] as number[],
  carePlans: [
    { id: 'plan-30', name: '30 Days', durationDays: 30, price: 30000, strikePrice: null, sessionCount: null, isActive: true },
    { id: 'plan-7', name: '7 Days', durationDays: 7, price: 1500, strikePrice: null, sessionCount: null, isActive: true },
  ],
};

const shifts = [
  { id: 'sh-24', name: '24 Hours', description: null, startTime: '08:00', hours: 24, pricingMode: 'MULTIPLIER', value: 1.5, displayOrder: 1, nursingServiceIds: [], isActive: true },
  { id: 'sh-night', name: 'Night Shift', description: null, startTime: '20:00', hours: 12, pricingMode: 'ADD_PER_DAY', value: 100, displayOrder: 2, nursingServiceIds: [], isActive: true },
];

let locks: any[] = [];

jest.mock('../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    nursingService: { findUnique: jest.fn(async () => service) },
    serviceShift: { findMany: jest.fn(async () => shifts) },
    bookingSlotLock: { findMany: jest.fn(async () => locks) },
  },
}));
jest.mock('../../src/modules/locations/location-pricing.service', () => {
  const actual = jest.requireActual('../../src/modules/locations/location-pricing.service');
  return { ...actual, resolveServiceArea: jest.fn(async () => null) };
});
jest.mock('../../src/utils/duration-discount.util', () => ({
  applyDurationDiscount: jest.fn(async ({ days, total }: { days: number; total: number }) =>
    days >= 20 ? { total: total - 500, discount: { amount: 500, minDays: 20, label: '20+ days' } } : { total, discount: null }),
}));

import { planLongTermSchedule, weekdaysLabel } from '../../src/modules/nursing/long-term-schedule';
import { quoteLongTerm } from '../../src/modules/nursing/long-term-quote';
import {
  assertStaffMatchesPreference,
  bookingsVisibleToGenderWhere,
  normaliseStaffGender,
  staffGenderWhere,
  staffMatchesPreference,
} from '../../src/utils/staff-gender';

// Monday 16 Nov 2026, 10:00 IST.
const NOW = new Date('2026-11-16T04:30:00.000Z');
const MON_FRI = [1, 2, 3, 4, 5];
const plan = (startDate: string, endDate: string, weekdays: number[], extra: Record<string, unknown> = {}) =>
  planLongTermSchedule({ startDate, endDate, weekdays }, { startMinute: 8 * 60, now: NOW, ...extra });

describe('long-term schedule planner', () => {
  test('Mon–Fri over four weeks is 20 care days, weekends off', () => {
    const p = plan('2026-11-23', '2026-12-20', MON_FRI);
    expect(p.careDays).toBe(20);
    expect(p.spanDays).toBe(28);
    expect(p.dates[0]).toBe('2026-11-23');
    expect(p.dates).not.toContain('2026-11-28'); // Saturday
    expect(p.dates[p.dates.length - 1]).toBe('2026-12-18'); // last Friday
    // 08:00 IST = 02:30 UTC.
    expect(p.startsAt[0]).toBe('2026-11-23T02:30:00.000Z');
  });

  test('every day counts every date, start and end inclusive', () => {
    expect(plan('2026-11-20', '2026-11-20', [0, 1, 2, 3, 4, 5, 6]).careDays).toBe(1);
    expect(plan('2026-11-20', '2026-12-19', [0, 1, 2, 3, 4, 5, 6]).careDays).toBe(30);
  });

  test('weekdays are de-duplicated and sorted', () => {
    expect(plan('2026-11-23', '2026-11-29', [5, 1, 1, 3]).weekdays).toEqual([1, 3, 5]);
  });

  test('end date before start date is refused', () => {
    expect(() => plan('2026-11-25', '2026-11-24', MON_FRI)).toThrow(/end date is before the start date/);
  });

  test('no weekdays selected is refused', () => {
    expect(() => plan('2026-11-23', '2026-11-30', [])).toThrow(/at least one day/);
    expect(() => plan('2026-11-23', '2026-11-30', [9, -1])).toThrow(/at least one day/);
  });

  test('a range with no matching day is refused', () => {
    // Sat 21 – Sun 22 Nov with Mon–Fri only.
    expect(() => plan('2026-11-21', '2026-11-22', MON_FRI)).toThrow(/None of the chosen days/);
  });

  test('a chosen day that never occurs in a short range is refused, not silently dropped', () => {
    // Mon 23 – Wed 25: Mon–Fri includes Thu/Fri, which are not in the range.
    expect(() => plan('2026-11-23', '2026-11-25', MON_FRI)).toThrow(/don't include Thursday, Friday/);
  });

  test('a start date in the past is refused', () => {
    expect(() => plan('2026-11-15', '2026-11-30', MON_FRI)).toThrow(/already passed/);
  });

  test('care starting today after the shift start has passed is refused', () => {
    // 10:00 IST now; an 08:00 shift today has already begun.
    expect(() => plan('2026-11-16', '2026-11-20', MON_FRI)).toThrow(/before now/);
    // A 20:00 shift today is fine.
    expect(plan('2026-11-16', '2026-11-20', MON_FRI, { startMinute: 20 * 60 }).careDays).toBe(5);
  });

  test('the range cap and invalid dates', () => {
    expect(() => plan('2026-11-23', '2027-12-31', MON_FRI)).toThrow(/up to 366 days/);
    expect(() => plan('2026-13-01', '2026-12-31', MON_FRI)).toThrow(/valid care start and end date/);
  });

  test('a day the service does not run is refused', () => {
    expect(() => plan('2026-11-23', '2026-12-06', [1, 6], { workingDays: MON_FRI })).toThrow(/does not run on Saturdays/);
  });

  test('a closed date on a care day is refused with every closed date listed', () => {
    const lock = { id: 'l1', scope: 'ALL', serviceType: null, nursingServiceId: null, staffProfileId: null,
      fromDate: '2026-11-25', toDate: '2026-11-26', startTime: null, endTime: null, reason: 'Holiday' };
    let error: any;
    try { plan('2026-11-23', '2026-12-04', MON_FRI, { locks: [lock] }); } catch (e) { error = e; }
    expect(error?.code).toBe('SLOT_LOCKED');
    expect(error.message).toMatch(/25 Nov 2026 \(Holiday\), 26 Nov 2026 \(Holiday\)/);
    expect(error.details.dates).toEqual(['2026-11-25', '2026-11-26']);
  });

  test('a closed date on a day off does not block the plan', () => {
    const lock = { id: 'l2', scope: 'ALL', serviceType: null, nursingServiceId: null, staffProfileId: null,
      fromDate: '2026-11-28', toDate: '2026-11-29', startTime: null, endTime: null, reason: null };
    expect(plan('2026-11-23', '2026-12-04', MON_FRI, { locks: [lock] }).careDays).toBe(10);
  });

  test('a lock window outside the shift start does not block that day', () => {
    const evening = { id: 'l3', scope: 'ALL', serviceType: null, nursingServiceId: null, staffProfileId: null,
      fromDate: '2026-11-25', toDate: '2026-11-25', startTime: '18:00', endTime: '22:00', reason: null };
    expect(plan('2026-11-23', '2026-11-27', MON_FRI, { locks: [evening] }).careDays).toBe(5);
    expect(() => plan('2026-11-23', '2026-11-27', MON_FRI, { locks: [evening], startMinute: 20 * 60 })).toThrow(/closed on 25 Nov/);
  });

  test('weekday labels', () => {
    expect(weekdaysLabel(MON_FRI)).toBe('Mon–Fri');
    expect(weekdaysLabel([0, 1, 2, 3, 4, 5, 6])).toBe('Every day');
    expect(weekdaysLabel([1, 3, 5])).toBe('Mon, Wed, Fri');
    expect(weekdaysLabel([6, 0])).toBe('Sat, Sun');
    expect(weekdaysLabel([5, 6, 0])).toBe('Fri–Sun');
  });
});

describe('long-term quote', () => {
  beforeEach(() => {
    locks = [];
    service.workingDays = [];
  });
  const schedule = { startDate: '2026-11-23', endDate: '2026-12-20', weekdays: MON_FRI };

  test('custom: the per-day price × the care days only', async () => {
    const q = await quoteLongTerm({ nursingServiceId: 'svc-lt', schedule, now: NOW });
    expect(q.custom).toBe(true);
    expect(q.days).toBe(20);
    expect(q.careCharges).toBe(24_000);
    expect(q.durationDiscount?.amount).toBe(500);
    expect(q.total).toBe(23_500);
    expect(q.schedule).toMatchObject({ careDays: 20, spanDays: 28, weekdaysLabel: 'Mon–Fri', startDate: '2026-11-23', endDate: '2026-12-20' });
    expect(q.endDate).toBe('2026-12-20');
    expect(q.startsAt).toHaveLength(20);
  });

  test("package: the package's daily rate, applied to the care days (not its 30)", async () => {
    const q = await quoteLongTerm({ nursingServiceId: 'svc-lt', carePlanId: 'plan-30', schedule, now: NOW });
    expect(q.dailyRate).toBe(1000);
    expect(q.days).toBe(20);
    expect(q.careCharges).toBe(20_000);
    expect(q.carePlanName).toBe('30 Days');
  });

  test('shift and nurses apply to the care days', async () => {
    const q = await quoteLongTerm({ nursingServiceId: 'svc-lt', schedule, shiftId: 'sh-24', nurseCount: 2, now: NOW });
    expect(q.careCharges).toBe(48_000);
    expect(q.shift?.adjustment).toBe(24_000);
    expect(q.total).toBe(72_000 - 500);
  });

  test("each care day starts at the shift's own start time", async () => {
    const q = await quoteLongTerm({ nursingServiceId: 'svc-lt', schedule, shiftId: 'sh-night', now: NOW });
    expect(q.schedule.startTime).toBe('20:00');
    expect(q.startsAt[0]).toBe('2026-11-23T14:30:00.000Z');
    // ADD_PER_DAY: ₹100 × 20 days.
    expect(q.shift?.adjustment).toBe(2000);
  });

  test("a built-in shift without a start time uses the app's start, else 08:00 / 20:00 for night", async () => {
    const byApp = await quoteLongTerm({ nursingServiceId: 'svc-lt', schedule, shiftName: 'Day Shift', fallbackStartMinute: 9 * 60, now: NOW });
    expect(byApp.schedule.startTime).toBe('09:00');
    const night = await quoteLongTerm({ nursingServiceId: 'svc-lt', schedule, shiftName: 'Night', now: NOW });
    expect(night.schedule.startTime).toBe('20:00');
  });

  test('closed dates for the service are refused', async () => {
    locks = [{ id: 'l1', scope: 'NURSING_SERVICE', serviceType: null, nursingServiceId: 'svc-lt', staffProfileId: null,
      fromDate: '2026-12-01', toDate: '2026-12-01', startTime: null, endTime: null, reason: null }];
    await expect(quoteLongTerm({ nursingServiceId: 'svc-lt', schedule, now: NOW })).rejects.toMatchObject({ code: 'SLOT_LOCKED' });
  });

  test("the service's working days are enforced", async () => {
    service.workingDays = [1, 2, 3, 4, 5];
    await expect(quoteLongTerm({ nursingServiceId: 'svc-lt', schedule: { ...schedule, weekdays: [0, 1] }, now: NOW }))
      .rejects.toThrow(/does not run on Sundays/);
  });
});

describe('provider gender preference', () => {
  test('profile genders are read whatever their spelling', () => {
    expect(normaliseStaffGender('Female')).toBe('FEMALE');
    expect(normaliseStaffGender(' f ')).toBe('FEMALE');
    expect(normaliseStaffGender('MALE')).toBe('MALE');
    expect(normaliseStaffGender('Other')).toBeNull();
    expect(normaliseStaffGender(null)).toBeNull();
  });

  test('matching', () => {
    expect(staffMatchesPreference(null, 'Male')).toBe(true);
    expect(staffMatchesPreference('FEMALE', 'female')).toBe(true);
    expect(staffMatchesPreference('FEMALE', 'Male')).toBe(false);
    // Unknown gender cannot be promised to a patient who asked for one.
    expect(staffMatchesPreference('MALE', null)).toBe(false);
  });

  test('prisma filters', () => {
    expect(staffGenderWhere(null)).toEqual({});
    expect(JSON.stringify(staffGenderWhere('FEMALE'))).toContain('"equals":"female"');
    expect(JSON.stringify(staffGenderWhere('FEMALE'))).not.toContain('"equals":"male"');
    expect(bookingsVisibleToGenderWhere('Male')).toEqual({ OR: [{ staffGenderPreference: null }, { staffGenderPreference: 'MALE' }] });
    expect(bookingsVisibleToGenderWhere(null)).toEqual({ staffGenderPreference: null });
  });

  test('a mismatch is refused with a code the apps can read', () => {
    expect(() => assertStaffMatchesPreference('FEMALE', 'Female')).not.toThrow();
    expect(() => assertStaffMatchesPreference('FEMALE', 'Male')).toThrow(/asked for a female provider/);
    let error: any;
    try { assertStaffMatchesPreference('MALE', 'Female', 'admin', 'Asha'); } catch (e) { error = e; }
    expect(error.code).toBe('STAFF_GENDER_MISMATCH');
    expect(error.statusCode).toBe(409);
    expect(error.message).toBe('The patient asked for a male provider; Asha is female.');
  });
});
