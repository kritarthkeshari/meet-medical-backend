import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { ConflictError } from '../../utils/errors';

/**
 * Admin booking locks: dates, or time windows on dates, when no booking is
 * taken.
 *
 * One place decides whether a lock applies, so the slot lists the apps are
 * shown and the checks run when a booking arrives can never disagree. Every
 * date and time here is wall-clock IST ("YYYY-MM-DD", "HH:MM"), like the rest
 * of the slot rules.
 */

const TZ_OFFSET_MINUTES = 330; // Asia/Kolkata, UTC+05:30

export const LOCK_SCOPES = ['ALL', 'SERVICE_TYPE', 'NURSING_SERVICE', 'PROVIDER'] as const;
export type LockScope = (typeof LOCK_SCOPES)[number];

type Db = Prisma.TransactionClient | typeof prisma;

/** What a booking is, for deciding which locks reach it. */
export interface LockTarget {
  /** ServiceType values, e.g. ['NURSE_VISIT']. Any one matching is enough. */
  serviceTypes?: (string | null | undefined)[];
  nursingServiceId?: string | null;
  staffProfileId?: string | null;
}

export interface LockRow {
  id: string;
  scope: string;
  serviceType: string | null;
  nursingServiceId: string | null;
  staffProfileId: string | null;
  fromDate: string;
  toDate: string;
  startTime: string | null;
  endTime: string | null;
  reason: string | null;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Minutes since midnight for "HH:MM"; null when it is not a time. */
export function lockMinutes(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min > 0)) return null;
  return h * 60 + min;
}

/** IST date key and minute of day for an instant. */
export function istParts(at: Date): { dateKey: string; minutes: number } {
  const shifted = new Date(at.getTime() + TZ_OFFSET_MINUTES * 60_000);
  return {
    dateKey: `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`,
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

/** "YYYY-MM-DD" n days after a date key. */
export function addDays(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const at = new Date(Date.UTC(y, m - 1, d + days));
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
}

export const isDateKey = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/** "20 Nov 2026" for messages. */
export function prettyDate(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d} ${months[m - 1] ?? ''} ${y}`;
}

/** Whether a lock reaches this target. */
export function lockApplies(lock: LockRow, target: LockTarget): boolean {
  switch (lock.scope) {
    case 'ALL':
      return true;
    case 'SERVICE_TYPE': {
      const types = (target.serviceTypes ?? []).filter(Boolean).map((t) => String(t).toUpperCase());
      return !!lock.serviceType && types.includes(lock.serviceType.toUpperCase());
    }
    case 'NURSING_SERVICE':
      return !!lock.nursingServiceId && lock.nursingServiceId === target.nursingServiceId;
    case 'PROVIDER':
      return !!lock.staffProfileId && lock.staffProfileId === target.staffProfileId;
    default:
      return false;
  }
}

/** The [start, end) minutes a lock closes on one of its days. Whole day when no times. */
export function lockRange(lock: Pick<LockRow, 'startTime' | 'endTime'>): [number, number] {
  const s = lockMinutes(lock.startTime);
  const e = lockMinutes(lock.endTime);
  if (s == null && e == null) return [0, 24 * 60];
  const start = s ?? 0;
  const end = e ?? 24 * 60;
  return end > start ? [start, end] : [0, 24 * 60];
}

export const isWholeDay = (lock: Pick<LockRow, 'startTime' | 'endTime'>) => {
  const [s, e] = lockRange(lock);
  return s === 0 && e >= 24 * 60;
};

/**
 * Active locks that reach a target and overlap [fromDate, toDate]. Never
 * throws for a missing table: an older database without the migration simply
 * has no locks, rather than refusing every booking.
 */
export async function loadLocks(
  target: LockTarget,
  fromDate: string,
  toDate: string,
  db: Db = prisma,
): Promise<LockRow[]> {
  const or: Prisma.BookingSlotLockWhereInput[] = [{ scope: 'ALL' }];
  const types = (target.serviceTypes ?? []).filter((t): t is string => !!t).map((t) => t.toUpperCase());
  if (types.length > 0) or.push({ scope: 'SERVICE_TYPE', serviceType: { in: types } });
  if (target.nursingServiceId) or.push({ scope: 'NURSING_SERVICE', nursingServiceId: target.nursingServiceId });
  if (target.staffProfileId) or.push({ scope: 'PROVIDER', staffProfileId: target.staffProfileId });
  // A client without the model (an isolated test double) has no locks.
  if (!db.bookingSlotLock) return [];
  try {
    const rows = await db.bookingSlotLock.findMany({
      where: { isActive: true, fromDate: { lte: toDate }, toDate: { gte: fromDate }, OR: or },
      orderBy: { fromDate: 'asc' },
    });
    return rows.filter((r) => lockApplies(r, target));
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2021') return [];
    throw err;
  }
}

/** The lock closing [start, end) minutes on a date, if any. */
export function findLock(locks: LockRow[], dateKey: string, start: number, end: number): LockRow | null {
  for (const lock of locks) {
    if (dateKey < lock.fromDate || dateKey > lock.toDate) continue;
    const [ls, le] = lockRange(lock);
    if (start < le && ls < Math.max(end, start + 1)) return lock;
  }
  return null;
}

/** Closed [start, end) minute ranges on a date. */
export function lockedRangesOn(locks: LockRow[], dateKey: string): { range: [number, number]; reason: string | null }[] {
  return locks
    .filter((l) => dateKey >= l.fromDate && dateKey <= l.toDate)
    .map((l) => ({ range: lockRange(l), reason: l.reason }));
}

/** The whole-day lock on a date, if any. */
export function dayLock(locks: LockRow[], dateKey: string): LockRow | null {
  return locks.find((l) => dateKey >= l.fromDate && dateKey <= l.toDate && isWholeDay(l)) ?? null;
}

export class SlotLockedError extends ConflictError {
  public readonly code = 'SLOT_LOCKED';
  public details: Record<string, unknown>;
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.details = details;
  }
}

function lockedMessage(lock: LockRow, dateKey: string): string {
  const when = isWholeDay(lock)
    ? prettyDate(dateKey)
    : `${prettyDate(dateKey)} between ${lock.startTime ?? '00:00'} and ${lock.endTime ?? '24:00'}`;
  const why = lock.reason?.trim() ? ` (${lock.reason.trim()})` : '';
  return `Bookings are closed on ${when}${why}. Please pick another date or time.`;
}

export interface LockCheck {
  /** IST date. */
  dateKey: string;
  /** Minute of day the visit starts. */
  start: number;
  /** Minute of day it ends; defaults to one minute after start. */
  end?: number;
}

/**
 * Refuses a booking any of whose visits fall on a locked date or inside a
 * locked window. Pass a transaction client to check inside the booking write.
 */
export async function assertNotLocked(target: LockTarget, checks: LockCheck[], db: Db = prisma): Promise<void> {
  const valid = checks.filter((c) => isDateKey(c.dateKey));
  if (valid.length === 0) return;
  const keys = valid.map((c) => c.dateKey).sort();
  const locks = await loadLocks(target, keys[0], keys[keys.length - 1], db);
  if (locks.length === 0) return;
  for (const c of valid) {
    const lock = findLock(locks, c.dateKey, c.start, c.end ?? c.start + 1);
    if (lock) {
      throw new SlotLockedError(lockedMessage(lock, c.dateKey), {
        date: c.dateKey,
        startTime: lock.startTime,
        endTime: lock.endTime,
        reason: lock.reason,
      });
    }
  }
}

/** Checks for a run of instants (each a visit start), `durationMinutes` long. */
export function checksForInstants(instants: Date[], durationMinutes = 1): LockCheck[] {
  return instants
    .filter((d) => !Number.isNaN(d.getTime()))
    .map((d) => {
      const { dateKey, minutes } = istParts(d);
      return { dateKey, start: minutes, end: Math.min(24 * 60, minutes + Math.max(1, durationMinutes)) };
    });
}

/**
 * Locked dates and windows over a date range, for calendars: each date with
 * whether all of it is closed, and the closed windows otherwise.
 */
export async function lockCalendar(target: LockTarget, fromDate: string, toDate: string) {
  const locks = await loadLocks(target, fromDate, toDate);
  const out: { date: string; fullDay: boolean; reason: string | null; windows: { start: string; end: string; reason: string | null }[] }[] = [];
  if (locks.length === 0) return out;
  const hhmm = (m: number) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  for (let key = fromDate, i = 0; key <= toDate && i < 400; key = addDays(key, 1), i++) {
    const ranges = lockedRangesOn(locks, key);
    if (ranges.length === 0) continue;
    const whole = dayLock(locks, key);
    out.push({
      date: key,
      fullDay: !!whole,
      reason: whole?.reason ?? ranges[0].reason ?? null,
      windows: whole ? [] : ranges.map((r) => ({ start: hhmm(r.range[0]), end: hhmm(r.range[1]), reason: r.reason })),
    });
  }
  return out;
}

/** The booking ServiceType values a home-care service is booked as. */
export function serviceTypesForNursingType(type: string | null | undefined): string[] {
  const t = (type || '').toUpperCase();
  if (t.includes('PHYSIO')) return ['PHYSIOTHERAPY'];
  if (t.includes('CARETAK')) return ['CARETAKER'];
  if (t.includes('INJECT')) return ['INJECTION', 'NURSE_VISIT'];
  return ['NURSE_VISIT'];
}
