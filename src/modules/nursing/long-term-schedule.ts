import { BadRequestError } from '../../utils/errors';
import { countWeekdaysInRange, dayNumber, istInstant, istNow, keyFromDayNumber, scheduledDates, weekdayOf } from './recurring-schedule';
import { findLock, isDateKey, prettyDate, SlotLockedError, type LockRow } from '../scheduling/slot-locks.service';

/**
 * Long-term care booked over a date range on chosen days of the week —
 * "Mon–Fri from 1 Dec to 31 Jan, weekends off".
 *
 * Unlike the Quick Care recurring plan there are no visits per day or visit
 * times: each chosen day is one day of care in the booked shift, priced by
 * long-term's own duration/shift rules (see care-pricing.ts) for exactly the
 * days chosen. The date maths is the recurring schedule's (IST calendar
 * dates, O(1) counting) so the two plans can never count a range differently.
 */

/** Longest range one long-term booking may span, start to end inclusive. */
export const LONG_TERM_MAX_RANGE_DAYS = 366;

export interface LongTermScheduleRequest {
  /** "YYYY-MM-DD", IST. */
  startDate: string;
  endDate: string;
  /** 0 = Sunday … 6 = Saturday. */
  weekdays: number[];
}

export interface LongTermPlan {
  startDate: string;
  endDate: string;
  /** Sorted, de-duplicated. */
  weekdays: number[];
  /** Calendar days from start to end, inclusive. */
  spanDays: number;
  /** Days of care: the dates in the range on a chosen weekday. */
  careDays: number;
  dates: string[];
  /** Each care day at the shift's start, as ISO instants. */
  startsAt: string[];
  /** Minute of day (IST) each care day starts. */
  startMinute: number;
}

export interface LongTermPlanOptions {
  /** The service's working days; empty means every day. */
  workingDays?: number[] | null;
  /** Minute of day (IST) the shift starts. */
  startMinute: number;
  /** Admin locks for this service over the range. */
  locks?: LockRow[];
  /** How long from the shift start a lock blocks a day (as the booking check does). */
  lockWindowMinutes?: number;
  maxRangeDays?: number;
  now?: Date;
}

export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Mon–Fri", "Every day", "Mon, Wed, Fri" — for notes, providers and admin. */
export function weekdaysLabel(weekdays: number[]): string {
  const days = [...new Set(weekdays)].filter((d) => d >= 0 && d <= 6).sort();
  if (days.length === 7) return 'Every day';
  if (days.length === 0) return '—';
  // A run inside the Monday-first week reads as a range.
  const mondayFirst = days.map((d) => (d + 6) % 7).sort((a, b) => a - b);
  const contiguous = mondayFirst.every((d, i) => i === 0 || d === mondayFirst[i - 1] + 1);
  if (contiguous && days.length >= 3) {
    return `${SHORT[(mondayFirst[0] + 1) % 7]}–${SHORT[(mondayFirst[mondayFirst.length - 1] + 1) % 7]}`;
  }
  return mondayFirst.map((d) => SHORT[(d + 1) % 7]).join(', ');
}

/** "HH:MM" → minutes, or null. */
export function hhmmMinutes(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h <= 23 && min <= 59 ? h * 60 + min : null;
}

/**
 * Checks a long-term schedule and lists its days of care. Throws
 * BadRequestError with a patient-readable message.
 */
export function planLongTermSchedule(req: LongTermScheduleRequest, opts: LongTermPlanOptions): LongTermPlan {
  const maxRange = opts.maxRangeDays ?? LONG_TERM_MAX_RANGE_DAYS;
  const now = opts.now ?? new Date();
  if (!req || !isDateKey(req.startDate) || !isDateKey(req.endDate)) {
    throw new BadRequestError('Choose a valid care start and end date.');
  }
  if (req.endDate < req.startDate) throw new BadRequestError('The end date is before the start date. Please pick a later end date.');

  const today = istNow(now).dateKey;
  if (req.startDate < today) throw new BadRequestError('The start date has already passed. Please pick today or later.');

  const spanDays = dayNumber(req.endDate) - dayNumber(req.startDate) + 1;
  if (spanDays > maxRange) {
    throw new BadRequestError(`Long-term care can be booked for up to ${maxRange} days at a time. Please pick an earlier end date.`);
  }

  const weekdays = [...new Set((Array.isArray(req.weekdays) ? req.weekdays : []).map(Number))]
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    .sort();
  if (weekdays.length === 0) throw new BadRequestError('Choose at least one day of the week for care.');

  const working = Array.isArray(opts.workingDays) ? opts.workingDays : [];
  const closedDay = working.length ? weekdays.find((d) => !working.includes(d)) : undefined;
  if (closedDay !== undefined) {
    throw new BadRequestError(`This service does not run on ${WEEKDAY_NAMES[closedDay]}s. Please remove it from your care days.`);
  }

  // Under a week, a chosen day that never occurs in the range would read on
  // the booking ("Sat, Sun") without being booked or charged: refuse it.
  if (weekdays.length < 7 && spanDays < 7) {
    const inRange = new Set<number>();
    for (let i = 0; i < spanDays; i++) inRange.add(weekdayOf(keyFromDayNumber(dayNumber(req.startDate) + i)));
    const outside = weekdays.filter((d) => !inRange.has(d));
    if (outside.length > 0 && outside.length < weekdays.length) {
      const names = outside.map((d) => WEEKDAY_NAMES[d]).join(', ');
      throw new BadRequestError(
        `Your dates don't include ${names}. Remove ${outside.length === 1 ? 'it' : 'them'} from your care days or extend the end date.`,
      );
    }
  }

  const careDays = countWeekdaysInRange(req.startDate, req.endDate, weekdays);
  if (careDays === 0) {
    throw new BadRequestError('None of the chosen days fall between these dates. Please change the dates or the days.');
  }

  const startMinute = Math.min(24 * 60 - 1, Math.max(0, Math.floor(opts.startMinute)));
  const dates = scheduledDates(req.startDate, req.endDate, weekdays);
  const first = istInstant(dates[0], startMinute);
  if (first.getTime() <= now.getTime()) {
    throw new BadRequestError(
      `Care on ${prettyDate(dates[0])} would start before now. Please start from a later date.`,
    );
  }

  const window = Math.max(1, opts.lockWindowMinutes ?? 60);
  const closed: { date: string; label: string; reason: string | null }[] = [];
  for (const date of dates) {
    const lock = findLock(opts.locks ?? [], date, startMinute, startMinute + window);
    if (lock) closed.push({ date, label: `${prettyDate(date)}${lock.reason ? ` (${lock.reason})` : ''}`, reason: lock.reason });
  }
  if (closed.length) {
    // Never skipped silently: the patient chose these days and is told which
    // ones are closed, the same as the recurring plan.
    const shown = closed.slice(0, 4).map((c) => c.label).join(', ');
    const more = closed.length > 4 ? ` and ${closed.length - 4} more` : '';
    throw new SlotLockedError(`Bookings are closed on ${shown}${more}. Please change your dates or care days.`, {
      date: closed[0].date,
      reason: closed[0].reason,
      dates: closed.map((c) => c.date),
    });
  }

  return {
    startDate: req.startDate,
    endDate: req.endDate,
    weekdays,
    spanDays,
    careDays,
    dates,
    startsAt: dates.map((d) => istInstant(d, startMinute).toISOString()),
    startMinute,
  };
}
