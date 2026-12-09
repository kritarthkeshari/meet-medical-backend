import {
  formatSlotLabel,
  parseSlotStartMinutes,
  slotsForDate,
  assertVisitTimesBookable,
  ServiceSchedule,
} from '../../../../src/modules/nursing/service-slots';
import { BadRequestError } from '../../../../src/utils/errors';

describe('Service Slots & Multi-Visit Unit Tests', () => {
  describe('formatSlotLabel', () => {
    it('formats range within AM properly', () => {
      expect(formatSlotLabel('06:00', '07:00')).toBe('06:00 - 07:00 AM');
      expect(formatSlotLabel('06:30', '07:30')).toBe('06:30 - 07:30 AM');
    });

    it('formats range across AM to PM properly', () => {
      expect(formatSlotLabel('11:30', '12:30')).toBe('11:30 AM - 12:30 PM');
    });

    it('formats range within PM properly', () => {
      expect(formatSlotLabel('12:00', '13:00')).toBe('12:00 - 01:00 PM');
      expect(formatSlotLabel('18:00', '19:00')).toBe('06:00 - 07:00 PM');
    });
  });

  describe('parseSlotStartMinutes', () => {
    it('parses 24h formats', () => {
      expect(parseSlotStartMinutes('06:00')).toBe(360);
      expect(parseSlotStartMinutes('13:30')).toBe(810);
    });

    it('parses 12h formats', () => {
      expect(parseSlotStartMinutes('06:00 AM')).toBe(360);
      expect(parseSlotStartMinutes('01:30 PM')).toBe(810);
    });

    it('parses range formats', () => {
      expect(parseSlotStartMinutes('06:00 - 07:00 AM')).toBe(360);
      expect(parseSlotStartMinutes('06:30 - 07:30 AM')).toBe(390);
      expect(parseSlotStartMinutes('12:00 - 01:00 PM')).toBe(720);
      expect(parseSlotStartMinutes('12:30 - 01:30 PM')).toBe(750);
      expect(parseSlotStartMinutes('01:00 - 02:00 PM')).toBe(780);
      expect(parseSlotStartMinutes('11:30 AM - 12:30 PM')).toBe(690);
    });

    it('returns null for invalid strings', () => {
      expect(parseSlotStartMinutes('invalid')).toBeNull();
      expect(parseSlotStartMinutes('')).toBeNull();
      expect(parseSlotStartMinutes(null)).toBeNull();
    });
  });

  describe('slotsForDate', () => {
    const defaultSchedule: ServiceSchedule = {
      workingDays: [0, 1, 2, 3, 4, 5, 6],
      timeSlots: [],
      slotMinutes: 60,
      minNoticeMinutes: 0,
    };

    it('generates slots starting from 06:00 AM by default with hourly intervals', () => {
      // Future date
      const slots = slotsForDate(defaultSchedule, '2026-12-01', new Date('2026-11-01T00:00:00Z'));
      expect(slots.length).toBeGreaterThan(0);
      expect(slots[0].start).toBe('06:00');
      expect(slots[0].end).toBe('07:00');
      expect(slots[0].label).toBe('06:00 - 07:00 AM');
      expect(slots[1].start).toBe('07:00');
      expect(slots[1].end).toBe('08:00');
      expect(slots[1].label).toBe('07:00 - 08:00 AM');

      // Verify no duplicates
      const starts = slots.map((s) => s.start);
      expect(new Set(starts).size).toBe(slots.length);
    });

    it('disables past slots on today based on start time', () => {
      // Current time is 1:00 PM (13:00) IST -> 07:30 UTC
      const now = new Date('2026-09-24T07:30:00Z'); // 13:00 IST
      const slots = slotsForDate(defaultSchedule, '2026-09-24', now);

      const slot9am = slots.find((s) => s.start === '09:00');
      const slot12pm = slots.find((s) => s.start === '12:00');
      const slot1pm = slots.find((s) => s.start === '13:00');
      const slot2pm = slots.find((s) => s.start === '14:00');

      expect(slot9am?.available).toBe(false);
      expect(slot9am?.reason).toBe('past');
      expect(slot12pm?.available).toBe(false);
      expect(slot1pm?.available).toBe(false);
      expect(slot2pm?.available).toBe(true);
    });
  });

  describe('assertVisitTimesBookable', () => {
    const schedule: ServiceSchedule = {
      workingDays: [0, 1, 2, 3, 4, 5, 6],
      timeSlots: [{ start: '06:00', end: '22:00' }],
      slotMinutes: 60,
      minNoticeMinutes: 0,
    };
    const futureDate = '2026-12-01';
    const now = new Date('2026-11-01T00:00:00Z');

    it('passes when slot count exactly equals visitsPerDay', () => {
      expect(() => {
        assertVisitTimesBookable(
          schedule,
          [futureDate],
          ['06:00 - 07:00 AM', '02:00 - 03:00 PM'],
          2,
          now,
        );
      }).not.toThrow();
    });

    it('throws BadRequestError when slot count does not match visitsPerDay', () => {
      expect(() => {
        assertVisitTimesBookable(
          schedule,
          [futureDate],
          ['06:00 - 07:00 AM'],
          2, // expects 2
          now,
        );
      }).toThrow(BadRequestError);
    });

    it('throws BadRequestError when duplicate slots are selected for the same day', () => {
      expect(() => {
        assertVisitTimesBookable(
          schedule,
          [futureDate],
          ['06:00 - 07:00 AM', '06:00 - 07:00 AM'],
          2,
          now,
        );
      }).toThrow(/Duplicate slots are not allowed/);
    });

    it('throws BadRequestError when past slot is selected', () => {
      const today = '2026-09-24';
      const nowTime = new Date('2026-09-24T07:30:00Z'); // 13:00 IST
      expect(() => {
        assertVisitTimesBookable(
          schedule,
          [today],
          ['12:00 - 01:00 PM'],
          1,
          nowTime,
        );
      }).toThrow(/already passed/);
    });

    it('throws BadRequestError when visitsPerDay exceeds total available slots for the date', () => {
      const tightSchedule: ServiceSchedule = {
        workingDays: [0, 1, 2, 3, 4, 5, 6],
        timeSlots: [
          { start: '06:00', end: '07:00' },
          { start: '08:00', end: '09:00' },
        ],
        slotMinutes: 60,
        minNoticeMinutes: 0,
      };
      // Only 2 slots exist, but user wants 3 visits
      expect(() => {
        assertVisitTimesBookable(
          tightSchedule,
          [futureDate],
          ['06:00 - 07:00 AM', '08:00 - 09:00 AM', '10:00 - 11:00 AM'],
          3,
          now,
        );
      }).toThrow(/Only 2 time slots are available/);
    });
  });
});
