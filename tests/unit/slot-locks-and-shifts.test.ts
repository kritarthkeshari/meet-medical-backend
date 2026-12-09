import {
  addDays,
  assertNotLocked,
  checksForInstants,
  dayLock,
  findLock,
  lockApplies,
  lockRange,
  type LockRow,
} from '../../src/modules/scheduling/slot-locks.service';
import { slotsForDate, upcomingDays } from '../../src/modules/nursing/service-slots';
import { packageDailyRate, shiftAdjustment } from '../../src/modules/nursing/care-pricing';
import { freeSlots, isSlotFree } from '../../src/modules/doctor/doctor-slots.service';

const lock = (over: Partial<LockRow>): LockRow => ({
  id: 'l1',
  scope: 'ALL',
  serviceType: null,
  nursingServiceId: null,
  staffProfileId: null,
  fromDate: '2026-11-20',
  toDate: '2026-11-20',
  startTime: null,
  endTime: null,
  reason: 'Holiday',
  ...over,
});

describe('slot locks', () => {
  test('scope decides which bookings a lock reaches', () => {
    expect(lockApplies(lock({ scope: 'ALL' }), {})).toBe(true);
    expect(lockApplies(lock({ scope: 'SERVICE_TYPE', serviceType: 'NURSE_VISIT' }), { serviceTypes: ['NURSE_VISIT'] })).toBe(true);
    expect(lockApplies(lock({ scope: 'SERVICE_TYPE', serviceType: 'NURSE_VISIT' }), { serviceTypes: ['DOCTOR_VISIT'] })).toBe(false);
    expect(lockApplies(lock({ scope: 'NURSING_SERVICE', nursingServiceId: 's1' }), { nursingServiceId: 's1' })).toBe(true);
    expect(lockApplies(lock({ scope: 'NURSING_SERVICE', nursingServiceId: 's1' }), { nursingServiceId: 's2' })).toBe(false);
    expect(lockApplies(lock({ scope: 'PROVIDER', staffProfileId: 'p1' }), { staffProfileId: 'p1' })).toBe(true);
    expect(lockApplies(lock({ scope: 'PROVIDER', staffProfileId: 'p1' }), {})).toBe(false);
  });

  test('no times means the whole day; a window closes only what overlaps it', () => {
    expect(lockRange(lock({}))).toEqual([0, 1440]);
    const window = lock({ startTime: '10:00', endTime: '12:00' });
    expect(lockRange(window)).toEqual([600, 720]);
    expect(findLock([window], '2026-11-20', 540, 600)).toBeNull(); // 09:00–10:00 ends as it starts
    expect(findLock([window], '2026-11-20', 570, 630)).not.toBeNull(); // 09:30–10:30 overlaps
    expect(findLock([window], '2026-11-20', 720, 780)).toBeNull(); // 12:00–13:00
    expect(findLock([window], '2026-11-21', 600, 660)).toBeNull(); // another day
  });

  test('a date range covers every day in it', () => {
    const range = lock({ fromDate: '2026-11-20', toDate: '2026-11-22' });
    expect(dayLock([range], '2026-11-19')).toBeNull();
    expect(dayLock([range], '2026-11-21')).not.toBeNull();
    expect(dayLock([range], '2026-11-23')).toBeNull();
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
  });

  test('instants are checked in IST', () => {
    // 2026-11-20 20:00 UTC is 21-Nov 01:30 IST.
    expect(checksForInstants([new Date('2026-11-20T20:00:00Z')], 60)).toEqual([{ dateKey: '2026-11-21', start: 90, end: 150 }]);
  });

  test('assertNotLocked refuses a booking on a locked date with the reason', async () => {
    const db = { bookingSlotLock: { findMany: jest.fn().mockResolvedValue([lock({})]) } } as any;
    await expect(
      assertNotLocked({ serviceTypes: ['NURSE_VISIT'] }, [{ dateKey: '2026-11-20', start: 600 }], db),
    ).rejects.toThrow(/closed on 20 Nov 2026 \(Holiday\)/);
    await expect(
      assertNotLocked({ serviceTypes: ['NURSE_VISIT'] }, [{ dateKey: '2026-11-19', start: 600 }], {
        bookingSlotLock: { findMany: jest.fn().mockResolvedValue([]) },
      } as any),
    ).resolves.toBeUndefined();
  });
});

describe('home-care slots with locks', () => {
  const schedule = { workingDays: [], timeSlots: [{ start: '09:00', end: '12:00' }], slotMinutes: 60, minNoticeMinutes: 0 };
  const now = new Date('2026-11-19T00:00:00Z');

  test('locked slots come back unavailable, marked locked, with the reason', () => {
    const slots = slotsForDate(schedule, '2026-11-20', now, [lock({ startTime: '10:00', endTime: '11:00' })]);
    expect(slots.map((s) => [s.start, s.available, s.reason])).toEqual([
      ['09:00', true, undefined],
      ['10:00', false, 'locked'],
      ['11:00', true, undefined],
    ]);
    expect(slots[1].lockReason).toBe('Holiday');
  });

  test('a fully locked day drops out of the day list', () => {
    const days = upcomingDays(schedule, 3, now, [lock({})]).map((d) => d.date);
    expect(days).not.toContain('2026-11-20');
    expect(days.length).toBeGreaterThan(0);
  });
});

describe('doctor slots with locks', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-11-19T00:00:00Z')));
  afterEach(() => jest.useRealTimers());

  const dp = { id: 'dp1', staffProfileId: 'st1', slotDurationMinutes: 30 };
  const db = (locks: LockRow[]) => ({
    doctorAvailability: {
      findMany: jest.fn().mockResolvedValue([{ startTime: '09:00', endTime: '11:00', isAvailable: true, date: new Date('2026-11-20T00:00:00Z') }]),
    },
    doctorBooking: { findMany: jest.fn().mockResolvedValue([]) },
    bookingSlotLock: { findMany: jest.fn().mockResolvedValue(locks) },
  }) as any;

  test('a provider lock removes the slots and refuses the booking', async () => {
    const locked = db([lock({ scope: 'PROVIDER', staffProfileId: 'st1', startTime: '10:00', endTime: '11:00' })]);
    const slots = await freeSlots(locked, dp, '2026-11-20');
    expect(slots.map((s) => s.start)).toEqual(['09:00', '09:30']);
    // 10:00 IST = 04:30 UTC
    expect(await isSlotFree(locked, dp, new Date('2026-11-20T04:30:00Z'))).toBe(false);
    expect(await isSlotFree(locked, dp, new Date('2026-11-20T03:30:00Z'))).toBe(true);
  });

  test("another provider's lock does not apply", async () => {
    const other = db([lock({ scope: 'PROVIDER', staffProfileId: 'someone-else' })]);
    expect((await freeSlots(other, dp, '2026-11-20')).length).toBe(4);
  });
});

describe('shift pricing', () => {
  // ₹1,000/day × 10 days × 1 nurse
  const care = 10_000;
  test('multiplier', () => {
    expect(shiftAdjustment({ pricingMode: 'MULTIPLIER', value: 1.5 }, care, 1000, 10, 1)).toBe(5000);
    expect(shiftAdjustment({ pricingMode: 'MULTIPLIER', value: 0.95 }, care, 1000, 10, 1)).toBe(-500);
    expect(shiftAdjustment({ pricingMode: 'MULTIPLIER', value: 1 }, care, 1000, 10, 1)).toBe(0);
  });
  test('add per day per nurse', () => {
    expect(shiftAdjustment({ pricingMode: 'ADD_PER_DAY', value: 200 }, care * 2, 1000, 10, 2)).toBe(4000);
  });
  test('fixed per-day rate replaces the daily rate', () => {
    expect(shiftAdjustment({ pricingMode: 'FIXED_PER_DAY', value: 1500 }, care, 1000, 10, 1)).toBe(5000);
    expect(shiftAdjustment({ pricingMode: 'FIXED_PER_DAY', value: 800 }, care, 1000, 10, 1)).toBe(-2000);
  });
  test('package price above ₹2000 is the whole package', () => {
    expect(packageDailyRate(30_000, 30)).toBe(1000);
    expect(packageDailyRate(1500, 30)).toBe(1500);
  });
});
