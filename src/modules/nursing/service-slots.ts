import { BadRequestError } from '../../utils/errors';
import { findLock, type LockRow } from '../scheduling/slot-locks.service';

/**
 * When a home-care service can be booked.
 *
 * A service states the days of the week it is carried out and the windows
 * inside those days; this turns that into the list of slots a patient may pick
 * for a given date, and checks a chosen time against the same rules when the
 * booking arrives. The app and the server therefore agree by construction: the
 * app shows what this produces, and the booking is checked against it again.
 *
 * Times are wall-clock in the operating timezone (IST), never UTC, because a
 * "09:00 visit" means nine in the morning where the patient lives.
 */

/** Minutes ahead of UTC for the timezone the business runs in. */
const TZ_OFFSET_MINUTES = 330; // Asia/Kolkata, UTC+05:30

export interface SlotWindow {
  start: string; // "09:00"
  end: string; // "13:00"
}

export interface ServiceSchedule {
  workingDays: number[];
  timeSlots: unknown;
  slotMinutes: number;
  minNoticeMinutes: number;
}

export interface Slot {
  /** "09:00", the wall-clock start of the slot. */
  start: string;
  /** "10:00", the wall-clock end. */
  end: string;
  /** "09:00 - 10:00 AM", formatted range label for UI. */
  label: string;
  /** The exact instant the slot starts, for booking. */
  startsAt: string;
  /** False when the slot is in the past, inside the notice period, or locked by an admin. */
  available: boolean;
  reason?: 'past' | 'notice' | 'locked';
  /** Why an admin closed it, when reason is 'locked'. */
  lockReason?: string | null;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const pad = (n: number) => String(n).padStart(2, '0');

/** Format "HH:MM" into "hh:mm AM/PM" */
export function format12h(hhmmStr: string): string {
  const parts = hhmmStr.split(':');
  const h = Number(parts[0]) || 0;
  const m = parts[1] || '00';
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${pad(h12)}:${m} ${ampm}`;
}

/** Format start and end times into clean range: "06:00 - 07:00 AM" or "11:30 AM - 12:30 PM" */
export function formatSlotLabel(startStr: string, endStr: string): string {
  const start12 = format12h(startStr);
  const end12 = format12h(endStr);
  const startParts = start12.split(' ');
  const endParts = end12.split(' ');
  if (startParts[1] === endParts[1]) {
    return `${startParts[0]} - ${endParts[0]} ${endParts[1]}`;
  }
  return `${start12} - ${end12}`;
}

/** Minutes since midnight for "HH:MM"; null when it is not a time. */
export function minutesOfDay(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/**
 * Robustly parses the START minute of any slot representation:
 * - "06:00" (24h)
 * - "06:00 AM" or "6:00 AM" (12h)
 * - "06:00 - 07:00 AM" or "06:00–07:00 AM" (range)
 * - "11:30 AM - 12:30 PM" (range)
 */
export function parseSlotStartMinutes(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const str = value.trim();
  if (!str) return null;

  // Direct 24h match first
  const direct24 = minutesOfDay(str);
  if (direct24 !== null) return direct24;

  let startPart = str;
  let overallSuffix = '';
  const rangeMatch = str.match(/([AaPp][Mm])\s*$/);
  if (rangeMatch) {
    overallSuffix = rangeMatch[1].toUpperCase();
  }

  if (str.includes('-') || str.includes('–')) {
    startPart = str.split(/[-–]/)[0].trim();
  }

  const ampmMatch = startPart.match(/^(\d{1,2}):(\d{2})\s*([AaPp][Mm])?$/);
  if (ampmMatch) {
    let hours = Number(ampmMatch[1]);
    const minutes = Number(ampmMatch[2]);
    const suffix = (ampmMatch[3] ? ampmMatch[3].toUpperCase() : overallSuffix);
    if (minutes > 59) return null;

    if (suffix === 'PM' && hours < 12) hours += 12;
    if (suffix === 'AM' && hours === 12) hours = 0;
    if (hours > 23) return null;
    return hours * 60 + minutes;
  }

  return minutesOfDay(startPart);
}

const hhmm = (minutes: number) => `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;

/** Stored JSON read defensively: a malformed window is dropped, not fatal. */
export function readWindows(timeSlots: unknown): SlotWindow[] {
  if (!Array.isArray(timeSlots)) return [];
  const windows: SlotWindow[] = [];
  for (const raw of timeSlots) {
    if (!raw || typeof raw !== 'object') continue;
    const start = minutesOfDay((raw as { start?: unknown }).start);
    const end = minutesOfDay((raw as { end?: unknown }).end);
    if (start === null || end === null || end <= start) continue;
    windows.push({ start: hhmm(start), end: hhmm(end) });
  }
  return windows.sort((a, b) => (minutesOfDay(a.start) ?? 0) - (minutesOfDay(b.start) ?? 0));
}

/** Wall-clock parts of an instant, in the operating timezone. */
function localParts(at: Date) {
  const shifted = new Date(at.getTime() + TZ_OFFSET_MINUTES * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    dateKey: `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`,
  };
}

/** The instant of a wall-clock time on a given local date. */
function instantOf(dateKey: string, minutes: number): Date {
  const [year, month, day] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, 0, minutes - TZ_OFFSET_MINUTES, 0, 0));
}

/** "2026-09-20" from a date string or instant, in the operating timezone. */
export function localDateKey(value: string | Date): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return value.trim();
  const at = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(at.getTime())) throw new BadRequestError('Invalid date.');
  return localParts(at).dateKey;
}

/** Whether the service is carried out on this weekday. Empty means every day. */
export function worksOnDay(schedule: Pick<ServiceSchedule, 'workingDays'>, weekday: number): boolean {
  const days = Array.isArray(schedule.workingDays) ? schedule.workingDays : [];
  return days.length === 0 || days.includes(weekday);
}

export const dayName = (weekday: number) => DAY_NAMES[weekday] ?? 'that day';

/**
 * Every slot on one local date, each marked bookable or not.
 *
 * Slots start from 06:00 AM by default, with 30-minute intervals and 60-minute duration.
 * Past slots and slots inside the notice period are returned rather than
 * hidden, so the app can grey out past times.
 */
export function slotsForDate(schedule: ServiceSchedule, dateKey: string, now = new Date(), locks: LockRow[] = []): Slot[] {
  const key = localDateKey(dateKey);
  const [year, month, day] = key.split('-').map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  if (!worksOnDay(schedule, weekday)) return [];

  const windows = readWindows(schedule.timeSlots);
  const duration = Math.max(15, Math.min(24 * 60, Number(schedule.slotMinutes) || 60));
  const step = duration;
  const notice = Math.max(0, Number(schedule.minNoticeMinutes) || 0);
  const earliest = new Date(now.getTime() + notice * 60_000);

  // Default windows starting from 06:00 AM to 22:00 PM if none configured
  const effective = windows.length > 0 ? windows : [{ start: '06:00', end: '22:00' }];

  const slots: Slot[] = [];
  const seenStarts = new Set<string>();

  for (const window of effective) {
    const from = minutesOfDay(window.start) ?? 360;
    const to = minutesOfDay(window.end) ?? 1320;
    for (let start = from; start + duration <= to; start += step) {
      const end = start + duration;
      const startStr = hhmm(start);
      if (seenStarts.has(startStr)) continue;
      seenStarts.add(startStr);

      const startsAt = instantOf(key, start);
      const past = startsAt.getTime() <= now.getTime();
      const tooSoon = !past && startsAt.getTime() < earliest.getTime();
      const endStr = hhmm(end);
      const lock = past || tooSoon ? null : findLock(locks, key, start, end);

      slots.push({
        start: startStr,
        end: endStr,
        label: formatSlotLabel(startStr, endStr),
        startsAt: startsAt.toISOString(),
        available: !past && !tooSoon && !lock,
        ...(past
          ? { reason: 'past' as const }
          : tooSoon
            ? { reason: 'notice' as const }
            : lock
              ? { reason: 'locked' as const, lockReason: lock.reason ?? null }
              : {}),
      });
    }
  }
  return slots;
}

/** The next few days that have at least one bookable slot left. */
export function upcomingDays(schedule: ServiceSchedule, days = 14, now = new Date(), locks: LockRow[] = []) {
  const out: { date: string; weekday: number; label: string; slotCount: number }[] = [];
  const today = localParts(now);
  for (let offset = 0; offset < days; offset++) {
    const at = new Date(instantOf(today.dateKey, 12 * 60).getTime() + offset * 86_400_000);
    const key = localParts(at).dateKey;
    const slots = slotsForDate(schedule, key, now, locks).filter((s) => s.available);
    const [year, month, day] = key.split('-').map(Number);
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (slots.length > 0) out.push({ date: key, weekday, label: dayName(weekday), slotCount: slots.length });
  }
  return out;
}

/**
 * Checks a time the patient asked for against the service's schedule.
 *
 * Refuses a time in the past, a time inside the notice period, a day the
 * service does not work, and a time outside its windows.
 */
export function assertSlotBookable(schedule: ServiceSchedule, when: Date | string, now = new Date()): void {
  const at = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(at.getTime())) throw new BadRequestError('Invalid visit time.');

  if (at.getTime() <= now.getTime()) {
    throw new BadRequestError('That visit time has already passed. Please pick a later time.');
  }

  const parts = localParts(at);
  if (!worksOnDay(schedule, parts.weekday)) {
    throw new BadRequestError(`This service is not carried out on ${dayName(parts.weekday)}. Please pick another day.`);
  }

  const notice = Math.max(0, Number(schedule.minNoticeMinutes) || 0);
  if (notice > 0 && at.getTime() < now.getTime() + notice * 60_000) {
    const hours = Math.floor(notice / 60);
    const label = hours >= 1 ? `${hours} hour${hours > 1 ? 's' : ''}` : `${notice} minutes`;
    throw new BadRequestError(`This service needs at least ${label} notice. Please pick a later time.`);
  }

  const windows = readWindows(schedule.timeSlots);
  const effective = windows.length > 0 ? windows : [{ start: '06:00', end: '22:00' }];

  const inWindow = effective.some((w) => {
    const from = minutesOfDay(w.start) ?? 0;
    const to = minutesOfDay(w.end) ?? 0;
    return parts.minutes >= from && parts.minutes < to;
  });
  if (!inWindow) {
    const offered = effective.map((w) => `${w.start}–${w.end}`).join(', ');
    throw new BadRequestError(`This service is carried out between ${offered}. Please pick a time in one of those.`);
  }
}

/**
 * Validates the visit times for a booking against the service's schedule:
 * - Ensures slot count matches visitsPerDay
 * - Rejects duplicate slots on the same day
 * - Validates each slot is in the future, inside working days and operating windows
 */
export function assertVisitTimesBookable(
  schedule: ServiceSchedule,
  dates: (Date | string)[],
  times: string[],
  visitsPerDay = 1,
  now = new Date(),
): void {
  if (times.length === 0) {
    throw new BadRequestError(`Please select ${visitsPerDay} time slot${visitsPerDay > 1 ? 's' : ''} for your visit${visitsPerDay > 1 ? 's' : ''}.`);
  }
  if (times.length !== visitsPerDay) {
    throw new BadRequestError(
      `Please select exactly ${visitsPerDay} time slot${visitsPerDay > 1 ? 's' : ''} (${times.length} selected).`
    );
  }

  // Prevent duplicate slots on the same day
  const normalized = times.map((t) => t.trim().toLowerCase());
  const uniqueTimes = new Set(normalized);
  if (uniqueTimes.size !== times.length) {
    throw new BadRequestError('Each visit on the same day must have a different time slot. Duplicate slots are not allowed.');
  }

  for (const date of dates) {
    const key = localDateKey(date instanceof Date ? date : String(date));
    const availableSlots = slotsForDate(schedule, key, now).filter((s) => s.available);
    if (availableSlots.length < visitsPerDay) {
      throw new BadRequestError(
        `Only ${availableSlots.length} time slot${availableSlots.length === 1 ? ' is' : 's are'} available on ${key}. Cannot book ${visitsPerDay} visits per day.`
      );
    }
    for (const time of times) {
      const minutes = parseSlotStartMinutes(time);
      if (minutes === null) throw new BadRequestError(`"${time}" is not a valid visit time.`);
      assertSlotBookable(schedule, instantOf(key, minutes), now);
    }
  }
}
