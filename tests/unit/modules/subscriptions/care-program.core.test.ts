import {
  addDays,
  adherenceByDay,
  daysLeft,
  isLowStock,
  isValidDay,
  istDay,
  istMinutes,
  logDayProblem,
  medicineDueOn,
  slotState,
  summarize,
  weekday,
} from '../../../../src/modules/subscriptions/subscriptions.care.core';

const med = (over: Record<string, unknown> = {}) => ({
  id: 'm1',
  status: 'ACTIVE',
  startDate: '2026-11-20',
  endDate: null as string | null,
  times: ['08:00', '20:00'],
  daysOfWeek: [] as number[],
  doseQuantity: 1,
  stockQuantity: 30 as number | null,
  refillThreshold: null as number | null,
  ...over,
});

describe('care program calendar', () => {
  it('reads days and minutes in IST whatever the server zone', () => {
    // 2026-11-25 20:00 UTC is 2026-11-26 01:30 IST.
    const at = new Date('2026-11-25T20:00:00Z');
    expect(istDay(at)).toBe('2026-11-26');
    expect(istMinutes(at)).toBe(90);
  });

  it('validates calendar days strictly', () => {
    expect(isValidDay('2026-02-28')).toBe(true);
    expect(isValidDay('2026-02-30')).toBe(false);
    expect(isValidDay('26-2-1')).toBe(false);
  });

  it('adds days across months and gives ISO weekdays', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(weekday('2026-11-23')).toBe(1); // Monday
    expect(weekday('2026-11-29')).toBe(7); // Sunday
  });
});

describe('medicine schedule', () => {
  it('is due only between its start and end, on its weekdays', () => {
    expect(medicineDueOn(med(), '2026-11-19')).toBe(false);
    expect(medicineDueOn(med(), '2026-11-20')).toBe(true);
    expect(medicineDueOn(med({ endDate: '2026-11-22' }), '2026-11-23')).toBe(false);
    expect(medicineDueOn(med({ daysOfWeek: [1, 3, 5] }), '2026-11-23')).toBe(true);
    expect(medicineDueOn(med({ daysOfWeek: [1, 3, 5] }), '2026-11-24')).toBe(false);
  });

  it('keeps a stopped course in its past days, and pauses drop doses', () => {
    const stopped = med({ status: 'STOPPED', endDate: '2026-11-24' });
    expect(medicineDueOn(stopped, '2026-11-24')).toBe(true);
    expect(medicineDueOn(stopped, '2026-11-25')).toBe(false);
    expect(medicineDueOn(med({ status: 'PAUSED' }), '2026-11-24')).toBe(false);
    // A stop recorded before the start date never comes due.
    expect(medicineDueOn(med({ status: 'STOPPED', startDate: '2026-12-01', endDate: '2026-11-30' }), '2026-12-01')).toBe(false);
  });

  it('turns a slot into due, overdue, upcoming or missed', () => {
    const today = '2026-11-25';
    expect(slotState(null, today, '08:00', today, 6 * 60)).toBe('UPCOMING');
    expect(slotState(null, today, '08:00', today, 7 * 60 + 30)).toBe('DUE');
    expect(slotState(null, today, '08:00', today, 9 * 60 + 1)).toBe('OVERDUE');
    expect(slotState(null, '2026-11-24', '08:00', today, 0)).toBe('MISSED');
    expect(slotState('TAKEN', '2026-11-24', '08:00', today, 0)).toBe('TAKEN');
  });
});

describe('adherence', () => {
  it('counts taken over scheduled; unlogged past doses are missed, today pending', () => {
    const logs = [
      { medicineId: 'm1', date: '2026-11-24', time: '08:00', status: 'TAKEN' },
      { medicineId: 'm1', date: '2026-11-25', time: '08:00', status: 'TAKEN' },
      { medicineId: 'm1', date: '2026-11-25', time: '20:00', status: 'SKIPPED' },
    ];
    const rows = adherenceByDay([med()], logs, ['2026-11-24', '2026-11-25', '2026-11-26'], '2026-11-26');
    expect(rows[0]).toMatchObject({ taken: 1, missed: 1, total: 2, percent: 50 });
    expect(rows[1]).toMatchObject({ taken: 1, skipped: 1, total: 2, percent: 50 });
    expect(rows[2]).toMatchObject({ taken: 0, pending: 2, missed: 0, percent: 0 });
    expect(summarize(rows)).toMatchObject({ taken: 2, total: 6, percent: 33 });
  });

  it('reports no percent on a day with nothing scheduled', () => {
    expect(adherenceByDay([med()], [], ['2026-11-01'], '2026-11-26')[0].percent).toBeNull();
  });
});

describe('stock', () => {
  it('works out days left from doses per day and weekdays', () => {
    expect(daysLeft(med({ stockQuantity: 10 }))).toBe(5);
    expect(daysLeft(med({ stockQuantity: 10, times: ['08:00'], daysOfWeek: [1] }))).toBe(70);
    expect(daysLeft(med({ stockQuantity: null }))).toBeNull();
  });

  it('flags low stock under a week, or at the set threshold', () => {
    expect(isLowStock(med({ stockQuantity: 14 }))).toBe(true);
    expect(isLowStock(med({ stockQuantity: 16 }))).toBe(false);
    expect(isLowStock(med({ stockQuantity: 16, refillThreshold: 20 }))).toBe(true);
    expect(isLowStock(med({ stockQuantity: 2, status: 'STOPPED' }))).toBe(false);
  });
});

describe('who may log which day', () => {
  it('refuses the future and limits how far back each role goes', () => {
    const today = '2026-11-25';
    expect(logDayProblem('2026-11-26', today, 'ADMIN')).toMatch(/future/);
    expect(logDayProblem('2026-11-18', today, 'PATIENT')).toBeNull();
    expect(logDayProblem('2026-11-17', today, 'PATIENT')).toMatch(/7 days/);
    expect(logDayProblem('2026-11-11', today, 'PROVIDER')).toBeNull();
    expect(logDayProblem('2026-10-01', today, 'ADMIN')).toBeNull();
  });
});
