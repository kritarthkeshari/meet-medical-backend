import { freeSlots, isSlotFree, toIst } from '../../src/modules/doctor/doctor-slots.service';

// A fake transaction client: availability rows and existing bookings for one doctor.
// Rows without a date are dated the requested Friday, 2026-11-20.
function fakeDb(rows: Array<{ startTime: string; endTime: string; isAvailable: boolean; date?: string }>, bookings: string[]) {
  return {
    doctorAvailability: {
      findMany: jest.fn().mockResolvedValue(rows.map((r) => ({ ...r, date: new Date(`${r.date ?? '2026-11-20'}T00:00:00.000Z`) }))),
    },
    doctorBooking: {
      findMany: jest.fn().mockResolvedValue(bookings.map((b) => ({ scheduledAt: new Date(b) }))),
    },
  } as any;
}

const dp = { id: 'dp1', slotDurationMinutes: 30, workingHoursStart: '09:00', workingHoursEnd: '12:00' };
// 10:00 IST on 2026-11-20 is 04:30 UTC.
const tenIst = new Date('2026-11-20T04:30:00.000Z');
const morning = { startTime: '09:00', endTime: '12:00', isAvailable: true };

describe('doctor slots', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-11-19T00:00:00Z')));
  afterEach(() => jest.useRealTimers());

  test('converts to IST wall clock', () => {
    expect(toIst(tenIst)).toEqual({ dateKey: '2026-11-20', minutes: 600 });
  });

  test('no availability added by the doctor means no slots, even within working hours', async () => {
    expect(await isSlotFree(fakeDb([], []), dp, tenIst)).toBe(false);
    expect(await freeSlots(fakeDb([], []), dp, '2026-11-20')).toEqual([]);
  });

  test('free inside a window the doctor added', async () => {
    expect(await isSlotFree(fakeDb([morning], []), dp, tenIst)).toBe(true);
  });

  test('a booking at the same time takes the slot', async () => {
    expect(await isSlotFree(fakeDb([morning], ['2026-11-20T04:30:00.000Z']), dp, tenIst)).toBe(false);
  });

  test('an overlapping booking 15 minutes earlier takes the slot', async () => {
    expect(await isSlotFree(fakeDb([morning], ['2026-11-20T04:15:00.000Z']), dp, tenIst)).toBe(false);
  });

  test('a booking ending exactly at the requested time does not', async () => {
    expect(await isSlotFree(fakeDb([morning], ['2026-11-20T04:00:00.000Z']), dp, tenIst)).toBe(true);
  });

  test('outside the doctor availability windows is not free', async () => {
    const db = fakeDb([{ startTime: '14:00', endTime: '16:00', isAvailable: true }], []);
    expect(await isSlotFree(db, dp, tenIst)).toBe(false);
  });

  test('a window marked unavailable blocks the slot', async () => {
    const db = fakeDb([morning, { startTime: '09:30', endTime: '10:30', isAvailable: false }], []);
    expect(await isSlotFree(db, dp, tenIst)).toBe(false);
  });

  test('free slots skip taken and blocked times', async () => {
    const db = fakeDb(
      [{ startTime: '09:00', endTime: '11:00', isAvailable: true }, { startTime: '10:30', endTime: '11:00', isAvailable: false }],
      ['2026-11-20T04:30:00.000Z'],
    );
    const slots = await freeSlots(db, dp, '2026-11-20');
    expect(slots.map((s) => s.start)).toEqual(['09:00', '09:30']);
    expect(slots[0].startsAt).toBe('2026-11-20T03:30:00.000Z');
  });

  test('a booking being rescheduled does not count against its own slot', async () => {
    const db = fakeDb([], []);
    await freeSlots(db, dp, '2026-11-20', 'booking-1');
    await isSlotFree(db, dp, tenIst, 'booking-1');
    for (const call of db.doctorBooking.findMany.mock.calls) {
      expect(call[0].where.id).toEqual({ not: 'booking-1' });
    }
  });

  test('availability repeats weekly on the weekday it was added for', async () => {
    // Added for Friday 2026-11-06; 2026-11-20 is a Friday two weeks later.
    const db = fakeDb([{ ...morning, date: '2026-11-06' }], []);
    expect(await isSlotFree(db, dp, tenIst)).toBe(true);
    expect((await freeSlots(db, dp, '2026-11-20')).length).toBe(6);
  });

  test('availability for another weekday does not apply', async () => {
    // 2026-11-16 is a Monday.
    const db = fakeDb([{ ...morning, date: '2026-11-16' }], []);
    expect(await isSlotFree(db, dp, tenIst)).toBe(false);
    expect(await freeSlots(db, dp, '2026-11-20')).toEqual([]);
  });
});
