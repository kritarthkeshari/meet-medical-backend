import { BadRequestError } from '../../utils/errors';
import { formatSlotLabel, minutesOfDay, parseSlotStartMinutes, readWindows, type ServiceSchedule } from './service-slots';
import { findLock, isDateKey, prettyDate, type LockRow } from '../scheduling/slot-locks.service';

/**
 * Recurring nursing visits: chosen days of the week × visits per day, over a
 * date range, at the same time slots every scheduled day.
 *
 * Everything that decides what a recurring booking is — how many visits, on
 * which dates, at which times, at what price — lives in this one file, so the
 * quote the app shows and the booking the server writes cannot disagree.
 *
 * Dates are IST calendar dates handled as "YYYY-MM-DD" strings and counted
 * with UTC-midnight arithmetic only (no local timezone, no DST), so a date
 * never drifts by a day whatever timezone the server runs in.
 */

// ─── Admin configuration ─────────────────────────────────────────────────────

export interface RecurringConfig {
  /** Whether patients may book this service as a recurring schedule. */
  enabled: boolean;
  /** Visits-per-day choices offered, from 1–4. */
  visitsPerDayOptions: number[];
  /** Longest schedule, start to end inclusive, in days. */
  maxRangeDays: number;
  /** Most visits one booking may hold. */
  maxVisits: number;
  /** Minutes required between the end of one visit and the start of the next on the same day. */
  minGapMinutes: number;
  /** Price of one visit; null means the service's per-visit price for the area. */
  perVisitPrice: number | null;
  /** Price of each 2nd, 3rd… visit on a day, as a % of the per-visit price (100 = same). */
  extraVisitPercent: number;
}

export const DEFAULT_RECURRING_CONFIG: RecurringConfig = {
  enabled: true,
  visitsPerDayOptions: [1, 2, 3, 4],
  maxRangeDays: 90,
  maxVisits: 200,
  minGapMinutes: 0,
  perVisitPrice: null,
  extraVisitPercent: 100,
};

const clampInt = (v: unknown, min: number, max: number, fallback: number) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** Reads stored or submitted config defensively; anything malformed falls back to the default. */
export function normaliseRecurringConfig(raw: unknown): RecurringConfig {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_RECURRING_CONFIG;
  const options = Array.isArray(r.visitsPerDayOptions)
    ? [...new Set(r.visitsPerDayOptions.map((v) => Math.floor(Number(v))).filter((v) => v >= 1 && v <= 4))].sort()
    : d.visitsPerDayOptions;
  const price = r.perVisitPrice === null || r.perVisitPrice === undefined || r.perVisitPrice === ''
    ? null
    : Number(r.perVisitPrice);
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : d.enabled,
    visitsPerDayOptions: options.length ? options : d.visitsPerDayOptions,
    maxRangeDays: clampInt(r.maxRangeDays, 1, 366, d.maxRangeDays),
    maxVisits: clampInt(r.maxVisits, 1, 1000, d.maxVisits),
    minGapMinutes: clampInt(r.minGapMinutes, 0, 720, d.minGapMinutes),
    perVisitPrice: price !== null && Number.isFinite(price) && price >= 0 ? Math.round(price * 100) / 100 : null,
    extraVisitPercent: clampInt(r.extraVisitPercent, 0, 200, d.extraVisitPercent),
  };
}

// ─── Dates ───────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');

/** Days since 1970-01-01 for a "YYYY-MM-DD" key (UTC midnight: no timezone, no DST). */
export function dayNumber(key: string): number {
  const [y, m, d] = key.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
}

export function keyFromDayNumber(n: number): string {
  const at = new Date(n * DAY_MS);
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
}

/** 0 = Sunday … 6 = Saturday. 1970-01-01 was a Thursday (4). */
export const weekdayOf = (key: string) => ((dayNumber(key) % 7) + 7 + 4) % 7;

/**
 * How many dates in [start, end] fall on one of `weekdays` — in O(1): every
 * full week contributes each selected day once, and only the leftover (< 7)
 * days need looking at.
 */
export function countWeekdaysInRange(start: string, end: string, weekdays: number[]): number {
  const selected = new Set(weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6));
  const span = dayNumber(end) - dayNumber(start) + 1;
  if (span <= 0 || selected.size === 0) return 0;
  const fullWeeks = Math.floor(span / 7);
  let count = fullWeeks * selected.size;
  const first = weekdayOf(start);
  for (let i = 0; i < span % 7; i++) {
    if (selected.has((first + i) % 7)) count++;
  }
  return count;
}

/** The concrete scheduled dates, in order. Bounded by the range cap before it is called. */
export function scheduledDates(start: string, end: string, weekdays: number[]): string[] {
  const selected = new Set(weekdays);
  const out: string[] = [];
  for (let n = dayNumber(start), last = dayNumber(end); n <= last; n++) {
    const key = keyFromDayNumber(n);
    if (selected.has(weekdayOf(key))) out.push(key);
  }
  return out;
}

/** The instant an IST wall-clock minute on a date starts. */
export function istInstant(dateKey: string, minutes: number): Date {
  return new Date(dayNumber(dateKey) * DAY_MS + (minutes - 330) * 60_000);
}

/** Today's IST date key and current IST minute. */
export function istNow(now = new Date()) {
  const shifted = new Date(now.getTime() + 330 * 60_000);
  return {
    dateKey: `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`,
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

// ─── Request & validation ────────────────────────────────────────────────────

export interface RecurringRequest {
  startDate: string;
  endDate: string;
  /** 0 = Sunday … 6 = Saturday. All seven means "every day". */
  weekdays: number[];
  visitsPerDay: number;
  /** One start time per visit, "HH:MM" (24h) or a slot label; the same every day. */
  times: string[];
}

export interface RecurringVisit {
  date: string;
  start: string; // "09:00"
  end: string;
  label: string;
  startsAt: string; // ISO instant
}

export interface RecurringPlan {
  dates: string[];
  times: { start: string; end: string; label: string; minutes: number }[];
  visits: RecurringVisit[];
  visitCount: number;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const hhmm = (m: number) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

/** True when [start, start+length) sits inside one of the service's windows. */
function fitsWindows(schedule: Pick<ServiceSchedule, 'timeSlots'>, start: number, length: number): boolean {
  const windows = readWindows(schedule.timeSlots);
  const effective = windows.length ? windows : [{ start: '06:00', end: '22:00' }];
  return effective.some((w) => {
    const from = minutesOfDay(w.start) ?? 0;
    const to = minutesOfDay(w.end) ?? 0;
    return start >= from && start + length <= to;
  });
}

/**
 * Checks a recurring request against the service and its admin config, and
 * builds the plan. Throws BadRequestError with a patient-readable message.
 * `locks` are the admin's closed dates/windows for this service over the range.
 */
export function planRecurring(
  schedule: ServiceSchedule,
  config: RecurringConfig,
  req: RecurringRequest,
  locks: LockRow[] = [],
  now = new Date(),
): RecurringPlan {
  if (!config.enabled) throw new BadRequestError('Recurring visits are not available for this service.');
  if (!isDateKey(req.startDate) || !isDateKey(req.endDate)) throw new BadRequestError('Choose a valid start and end date.');
  if (req.endDate < req.startDate) throw new BadRequestError('The end date is before the start date.');

  const today = istNow(now);
  if (req.startDate < today.dateKey) throw new BadRequestError('The start date has already passed. Please pick today or later.');

  const span = dayNumber(req.endDate) - dayNumber(req.startDate) + 1;
  if (span > config.maxRangeDays) {
    throw new BadRequestError(`A recurring schedule can cover at most ${config.maxRangeDays} days. Please shorten the date range.`);
  }

  const weekdays = [...new Set((req.weekdays ?? []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
  if (weekdays.length === 0) throw new BadRequestError('Choose at least one day of the week.');
  const working = Array.isArray(schedule.workingDays) ? schedule.workingDays : [];
  const closedDay = working.length ? weekdays.find((d) => !working.includes(d)) : undefined;
  if (closedDay !== undefined) {
    throw new BadRequestError(`This service does not run on ${DAY_NAMES[closedDay]}s. Please remove it from your days.`);
  }

  // Specific days must each actually occur in the range — otherwise the
  // patient picks e.g. Sun/Mon/Tue with a one-day range and is billed for one
  // day while the booking reads "Sun, Mon, Tue". ("Every day" just means
  // daily over whatever range is chosen.)
  if (weekdays.length < 7 && span < 7) {
    const inRange = new Set<number>();
    for (let i = 0; i < span; i++) inRange.add(weekdayOf(keyFromDayNumber(dayNumber(req.startDate) + i)));
    const outside = weekdays.filter((d) => !inRange.has(d));
    if (outside.length > 0 && outside.length < weekdays.length) {
      const names = outside.map((d) => DAY_NAMES[d]).join(', ');
      throw new BadRequestError(
        `Your dates don't include ${names}. Remove ${outside.length === 1 ? 'it' : 'them'} from your days or extend the end date.`,
      );
    }
  }

  const vpd = Math.floor(Number(req.visitsPerDay));
  if (!config.visitsPerDayOptions.includes(vpd)) {
    throw new BadRequestError(`Choose ${config.visitsPerDayOptions.join(', ')} visits per day.`);
  }
  const rawTimes = Array.isArray(req.times) ? req.times : [];
  if (rawTimes.length !== vpd) {
    throw new BadRequestError(`Please pick exactly ${vpd} time slot${vpd > 1 ? 's' : ''} (${rawTimes.length} picked).`);
  }

  const length = Math.max(15, Math.min(24 * 60, Number(schedule.slotMinutes) || 60));
  const starts = rawTimes.map((t) => parseSlotStartMinutes(t));
  if (starts.some((m) => m === null)) throw new BadRequestError('One of the chosen times is not a valid time.');
  const sorted = (starts as number[]).slice().sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1]) throw new BadRequestError('Each visit on a day needs a different time.');
    if (sorted[i] < sorted[i - 1] + length + config.minGapMinutes) {
      const need = config.minGapMinutes ? ` with at least ${config.minGapMinutes} minutes between visits` : '';
      throw new BadRequestError(`Visits on the same day cannot overlap${need}. ${hhmm(sorted[i - 1])} and ${hhmm(sorted[i])} are too close.`);
    }
  }
  for (const m of sorted) {
    if (!fitsWindows(schedule, m, length)) {
      throw new BadRequestError(`${hhmm(m)} is outside this service's visit hours. Please pick another time.`);
    }
  }

  const visitCount = countWeekdaysInRange(req.startDate, req.endDate, weekdays) * vpd;
  if (visitCount === 0) throw new BadRequestError('None of the chosen days fall inside this date range.');
  if (visitCount > config.maxVisits) {
    throw new BadRequestError(`This schedule has ${visitCount} visits; at most ${config.maxVisits} can be booked at once.`);
  }

  const dates = scheduledDates(req.startDate, req.endDate, weekdays);
  const times = sorted.map((m) => ({ start: hhmm(m), end: hhmm(m + length), label: formatSlotLabel(hhmm(m), hhmm(m + length)), minutes: m }));

  // The first visits must not have passed and must respect the notice period.
  const earliest = now.getTime() + Math.max(0, Number(schedule.minNoticeMinutes) || 0) * 60_000;
  const visits: RecurringVisit[] = [];
  const closed: string[] = [];
  for (const date of dates) {
    for (const t of times) {
      const at = istInstant(date, t.minutes);
      if (at.getTime() <= earliest) {
        throw new BadRequestError(
          `The ${t.label} visit on ${prettyDate(date)} is too soon. Please start from a later date or pick a later time.`,
        );
      }
      const lock = findLock(locks, date, t.minutes, t.minutes + length);
      if (lock) {
        closed.push(`${prettyDate(date)}${lock.startTime ? ` ${t.label}` : ''}${lock.reason ? ` (${lock.reason})` : ''}`);
        continue;
      }
      visits.push({ date, start: t.start, end: t.end, label: t.label, startsAt: at.toISOString() });
    }
  }
  if (closed.length) {
    const shown = [...new Set(closed)].slice(0, 4).join(', ');
    const more = closed.length > 4 ? ` and ${closed.length - 4} more` : '';
    throw new BadRequestError(`Bookings are closed on ${shown}${more}. Please change your dates, days or times.`);
  }

  return { dates, times, visits, visitCount };
}

// ─── Price ───────────────────────────────────────────────────────────────────

/**
 * Visit charges: every scheduled day's first visit at the per-visit price,
 * and each further visit that day at `extraVisitPercent` of it.
 */
export function recurringVisitCharges(perVisit: number, days: number, visitsPerDay: number, extraVisitPercent: number): number {
  const first = perVisit * days;
  const extra = perVisit * (extraVisitPercent / 100) * days * Math.max(0, visitsPerDay - 1);
  return Math.round(first + extra);
}
