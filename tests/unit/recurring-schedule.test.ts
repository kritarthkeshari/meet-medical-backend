import {
  countWeekdaysInRange,
  dayNumber,
  istInstant,
  keyFromDayNumber,
  normaliseRecurringConfig,
  planRecurring,
  recurringVisitCharges,
  scheduledDates,
  weekdayOf,
  DEFAULT_RECURRING_CONFIG,
} from '../../src/modules/nursing/recurring-schedule';

const ALL = [0, 1, 2, 3, 4, 5, 6];
const MON = 1;

const schedule = {
  workingDays: [] as number[],
  timeSlots: [{ start: '06:00', end: '22:00' }],
  slotMinutes: 60,
  minNoticeMinutes: 0,
};
const config = { ...DEFAULT_RECURRING_CONFIG };
// Sat 14 Nov 2026, 10:00 IST.
const NOW = new Date('2026-11-14T04:30:00.000Z');

describe('date math (IST date-only)', () => {
  test('weekdays are right for known dates', () => {
    expect(weekdayOf('2026-11-16')).toBe(1); // Monday
    expect(weekdayOf('2026-11-15')).toBe(0); // Sunday
    expect(weekdayOf('2026-12-17')).toBe(4); // Thursday
    expect(weekdayOf('1970-01-01')).toBe(4); // Thursday
    expect(weekdayOf('2024-02-29')).toBe(4); // leap day, Thursday
  });

  test('day numbers round-trip across month, year and leap boundaries', () => {
    for (const key of ['2026-12-31', '2027-01-01', '2028-02-28', '2028-02-29', '2028-03-01']) {
      expect(keyFromDayNumber(dayNumber(key))).toBe(key);
    }
    expect(dayNumber('2027-01-01') - dayNumber('2026-12-31')).toBe(1);
  });

  test('IST wall clock maps to the right instant', () => {
    expect(istInstant('2026-11-16', 9 * 60).toISOString()).toBe('2026-11-16T03:30:00.000Z');
    // 00:30 IST is still the previous UTC day: must not drift.
    expect(istInstant('2026-11-16', 30).toISOString()).toBe('2026-11-15T19:00:00.000Z');
  });
});

describe('visit count (O(1))', () => {
  test('every day, 16–20 Nov, 2 a day → 10 visits', () => {
    expect(countWeekdaysInRange('2026-11-16', '2026-11-20', ALL) * 2).toBe(10);
  });

  test('only Monday, 16 Nov–17 Dec 2026 → 5 visits (16, 23, 30 Nov; 7, 14 Dec)', () => {
    expect(countWeekdaysInRange('2026-11-16', '2026-12-17', [MON])).toBe(5);
    expect(scheduledDates('2026-11-16', '2026-12-17', [MON])).toEqual([
      '2026-11-16', '2026-11-23', '2026-11-30', '2026-12-07', '2026-12-14',
    ]);
  });

  test('only Monday, 17 Nov–16 Dec 2026 → 4 visits (the screenshot)', () => {
    expect(countWeekdaysInRange('2026-11-17', '2026-12-16', [MON])).toBe(4);
  });

  test('edge cases', () => {
    expect(countWeekdaysInRange('2026-11-16', '2026-11-16', [MON])).toBe(1);
    expect(countWeekdaysInRange('2026-11-17', '2026-11-17', [MON])).toBe(0);
    expect(countWeekdaysInRange('2026-11-20', '2026-11-16', ALL)).toBe(0); // end before start
    expect(countWeekdaysInRange('2026-11-16', '2026-11-30', [])).toBe(0);
    expect(countWeekdaysInRange('2026-11-16', '2026-11-22', [1, 1, 9, -1])).toBe(1); // dupes & junk ignored
  });

  test('O(1) count always equals the enumerated schedule', () => {
    let seed = 7;
    const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 500; i++) {
      const start = keyFromDayNumber(dayNumber('2026-01-01') + rand(800));
      const end = keyFromDayNumber(dayNumber(start) + rand(120));
      const days = ALL.filter(() => rand(2) === 1);
      expect(countWeekdaysInRange(start, end, days)).toBe(scheduledDates(start, end, days).length);
    }
  });
});

describe('price', () => {
  test('per visit × visits', () => {
    expect(recurringVisitCharges(259, 4, 1, 100)).toBe(1036); // the screenshot
    expect(recurringVisitCharges(500, 5, 2, 100)).toBe(5000);
  });
  test('extra visits on a day can be priced differently', () => {
    expect(recurringVisitCharges(500, 5, 2, 50)).toBe(2500 + 1250);
    expect(recurringVisitCharges(500, 5, 3, 0)).toBe(2500);
  });
});

describe('config', () => {
  test('defaults and clamping', () => {
    expect(normaliseRecurringConfig(null)).toEqual(DEFAULT_RECURRING_CONFIG);
    const c = normaliseRecurringConfig({ enabled: false, visitsPerDayOptions: [4, 2, 2, 9], maxRangeDays: 9999, maxVisits: 0, minGapMinutes: -5, perVisitPrice: '299', extraVisitPercent: 500 });
    expect(c).toEqual({ enabled: false, visitsPerDayOptions: [2, 4], maxRangeDays: 366, maxVisits: 1, minGapMinutes: 0, perVisitPrice: 299, extraVisitPercent: 200 });
  });
});

describe('plan validation', () => {
  const req = (over: Record<string, unknown> = {}) => ({
    startDate: '2026-11-16', endDate: '2026-11-20', weekdays: ALL, visitsPerDay: 2, times: ['09:00', '14:00'], ...over,
  });

  test('builds the concrete visits in order', () => {
    const plan = planRecurring(schedule, config, req(), [], NOW);
    expect(plan.visitCount).toBe(10);
    expect(plan.visits).toHaveLength(10);
    expect(plan.visits[0]).toMatchObject({ date: '2026-11-16', start: '09:00', end: '10:00', startsAt: '2026-11-16T03:30:00.000Z' });
    expect(plan.visits[1]).toMatchObject({ date: '2026-11-16', start: '14:00' });
  });

  test('times may be slot labels and arrive in any order', () => {
    const plan = planRecurring(schedule, config, req({ times: ['02:00 - 03:00 PM', '09:00 - 10:00 AM'] }), [], NOW);
    expect(plan.times.map((t) => t.start)).toEqual(['09:00', '14:00']);
  });

  test.each([
    [{ endDate: '2026-11-10' }, /before the start/],
    [{ startDate: '2026-11-13', endDate: '2026-11-20' }, /already passed/],
    [{ startDate: '2026-31-99' }, /valid start and end/],
    [{ weekdays: [] }, /at least one day/],
    [{ visitsPerDay: 5, times: ['09:00'] }, /visits per day/],
    [{ times: ['09:00'] }, /exactly 2 time slots/],
    [{ times: ['09:00', '09:00'] }, /different time/],
    [{ times: ['09:00', '09:30'] }, /cannot overlap/],
    [{ times: ['05:00', '14:00'] }, /outside this service's visit hours/],
    [{ times: ['09:00', 'soon'] }, /not a valid time/],
    [{ weekdays: [MON], startDate: '2026-11-17', endDate: '2026-11-22' }, /None of the chosen days/],
    // Sun/Mon/Tue chosen, but the range is Monday only.
    [{ weekdays: [0, 1, 2], startDate: '2026-11-16', endDate: '2026-11-16' }, /don't include Sunday, Tuesday/],
    [{ weekdays: [1, 3], startDate: '2026-11-16', endDate: '2026-11-17' }, /don't include Wednesday\. Remove it/],
  ])('refuses %o', (over, message) => {
    expect(() => planRecurring(schedule, config, req(over), [], NOW)).toThrow(message as RegExp);
  });

  test('every chosen day inside a short range, or "every day", is fine', () => {
    const one = planRecurring(schedule, config, req({ weekdays: [MON], startDate: '2026-11-16', endDate: '2026-11-16' }), [], NOW);
    expect(one.visitCount).toBe(2);
    // Every day over Mon–Fri = daily for those five days.
    expect(planRecurring(schedule, config, req(), [], NOW).visitCount).toBe(10);
  });

  test('a disabled service refuses', () => {
    expect(() => planRecurring(schedule, { ...config, enabled: false }, req(), [], NOW)).toThrow(/not available/);
  });

  test('caps the range and the number of visits', () => {
    expect(() => planRecurring(schedule, { ...config, maxRangeDays: 3 }, req(), [], NOW)).toThrow(/at most 3 days/);
    expect(() => planRecurring(schedule, { ...config, maxVisits: 9 }, req(), [], NOW)).toThrow(/at most 9 can be booked/);
  });

  test('enforces the admin gap between same-day visits', () => {
    // 09:00–10:00 then 10:30: fine with no gap, refused with a 45-minute gap.
    expect(() => planRecurring(schedule, config, req({ times: ['09:00', '10:30'] }), [], NOW)).not.toThrow();
    expect(() => planRecurring(schedule, { ...config, minGapMinutes: 45 }, req({ times: ['09:00', '10:30'] }), [], NOW)).toThrow(/45 minutes/);
  });

  test('days the service does not run are refused', () => {
    expect(() => planRecurring({ ...schedule, workingDays: [1, 3, 5] }, config, req(), [], NOW)).toThrow(/does not run on Sundays/);
    expect(() => planRecurring({ ...schedule, workingDays: [1, 3, 5] }, config, req({ weekdays: [1, 3] }), [], NOW)).not.toThrow();
  });

  test('a first visit that has passed or is inside the notice period is refused', () => {
    // Today, 09:00 IST has already passed at 10:00 IST.
    expect(() => planRecurring(schedule, config, req({ startDate: '2026-11-14' }), [], NOW)).toThrow(/too soon/);
    // 14:00 today is fine without notice, refused with a 5-hour notice.
    const today = req({ startDate: '2026-11-14', visitsPerDay: 1, times: ['14:00'] });
    expect(() => planRecurring(schedule, config, today, [], NOW)).not.toThrow();
    expect(() => planRecurring({ ...schedule, minNoticeMinutes: 300 }, config, today, [], NOW)).toThrow(/too soon/);
  });

  test('admin locks inside the schedule are refused with the dates', () => {
    const lock = { id: 'l', scope: 'ALL', serviceType: null, nursingServiceId: null, staffProfileId: null,
      fromDate: '2026-11-18', toDate: '2026-11-18', startTime: null, endTime: null, reason: 'Holiday' };
    expect(() => planRecurring(schedule, config, req(), [lock], NOW)).toThrow(/closed on 18 Nov 2026 \(Holiday\)/);
    const window = { ...lock, startTime: '13:00', endTime: '15:00' };
    expect(() => planRecurring(schedule, config, req({ visitsPerDay: 1, times: ['09:00'] }), [window], NOW)).not.toThrow();
  });
});
