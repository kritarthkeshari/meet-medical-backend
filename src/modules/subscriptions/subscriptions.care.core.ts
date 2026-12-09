/**
 * Pure rules of the care program (daily routine, medicines, adherence). Days
 * are IST calendar days as "YYYY-MM-DD" and times are "HH:mm", so nothing here
 * depends on the server's time zone. No database access: unit-tested directly.
 */

export const CARE_TIME_ZONE = 'Asia/Kolkata';
/** A dose or task is "due" this long either side of its time, then overdue. */
export const DUE_WINDOW_MIN = 60;
/** How far back the patient and the care team may tick something off. */
export const BACKFILL_DAYS = { PATIENT: 7, PROVIDER: 14, ADMIN: 60 } as const;
/** Days of logs kept in the cached bundle (the 30-day adherence report). */
export const HISTORY_DAYS = 30;

export type CareRole = 'PATIENT' | 'PROVIDER' | 'ADMIN';

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: CARE_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: CARE_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The IST calendar day of an instant. */
export const istDay = (at: Date = new Date()): string => dayFmt.format(at);

/** Minutes since IST midnight of an instant. */
export function istMinutes(at: Date = new Date()): number {
  const [h, m] = timeFmt.format(at).split(':').map(Number);
  return (h % 24) * 60 + m;
}

export const minutesOf = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

export function isValidDay(day: string): boolean {
  if (!DAY_RE.test(day)) return false;
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** ISO weekday of a calendar day: 1 = Monday ... 7 = Sunday. */
export function weekday(day: string): number {
  const w = new Date(`${day}T00:00:00Z`).getUTCDay();
  return w === 0 ? 7 : w;
}

export const asDays = (v: unknown): number[] =>
  Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))].sort((a, b) => a - b) : [];

export const asTimes = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.map(String).filter((t) => TIME_RE.test(t)))].sort() : [];

/** Empty list = every day. */
export const onWeekday = (daysOfWeek: unknown, day: string): boolean => {
  const days = asDays(daysOfWeek);
  return days.length === 0 || days.includes(weekday(day));
};

export interface MedicineLike {
  status: string;
  startDate: string;
  endDate: string | null;
  times: unknown;
  daysOfWeek: unknown;
  doseQuantity: number;
  stockQuantity: number | null;
  refillThreshold: number | null;
}

/**
 * Whether a medicine has doses on a day. A stopped or completed medicine still
 * counts for the days it was taken (its endDate is set when it stops), so past
 * adherence does not change when a course ends. Paused medicines have no doses.
 */
export function medicineDueOn(m: MedicineLike, day: string): boolean {
  if (m.status === 'PAUSED') return false;
  if (day < m.startDate) return false;
  if (m.endDate && day > m.endDate) return false;
  if (m.status !== 'ACTIVE' && !m.endDate) return false;
  return asTimes(m.times).length > 0 && onWeekday(m.daysOfWeek, day);
}

export type SlotState = 'TAKEN' | 'SKIPPED' | 'MISSED' | 'DUE' | 'OVERDUE' | 'UPCOMING' | 'DONE';

/**
 * What a scheduled slot looks like now: a logged status wins; otherwise a past
 * day is MISSED, and today's slot is UPCOMING, DUE (within an hour of its time)
 * or OVERDUE (more than an hour late, still loggable today).
 */
export function slotState(logged: string | null | undefined, day: string, time: string, today: string, nowMin: number): SlotState {
  if (logged) return logged as SlotState;
  if (day < today) return 'MISSED';
  if (day > today) return 'UPCOMING';
  const t = minutesOf(time);
  if (nowMin < t - DUE_WINDOW_MIN) return 'UPCOMING';
  if (nowMin <= t + DUE_WINDOW_MIN) return 'DUE';
  return 'OVERDUE';
}

export interface DayAdherence {
  date: string;
  taken: number;
  skipped: number;
  missed: number;
  pending: number;
  total: number;
  /** Null when nothing was scheduled that day. */
  percent: number | null;
}

/**
 * Dose adherence per day. A dose with no log counts as missed on past days and
 * pending today; percent is taken out of everything scheduled that day.
 */
export function adherenceByDay(
  medicines: (MedicineLike & { id: string })[],
  logs: { medicineId: string; date: string; time: string; status: string }[],
  days: string[],
  today: string,
): DayAdherence[] {
  const byKey = new Map(logs.map((l) => [`${l.medicineId}|${l.date}|${l.time}`, l.status]));
  return days.map((date) => {
    const row: DayAdherence = { date, taken: 0, skipped: 0, missed: 0, pending: 0, total: 0, percent: null };
    for (const m of medicines) {
      if (!medicineDueOn(m, date)) continue;
      for (const time of asTimes(m.times)) {
        row.total += 1;
        const s = byKey.get(`${m.id}|${date}|${time}`);
        if (s === 'TAKEN') row.taken += 1;
        else if (s === 'SKIPPED') row.skipped += 1;
        else if (s === 'MISSED' || date < today) row.missed += 1;
        else row.pending += 1;
      }
    }
    row.percent = row.total ? Math.round((row.taken / row.total) * 100) : null;
    return row;
  });
}

export function summarize(rows: DayAdherence[]) {
  const t = rows.reduce((a, r) => ({ taken: a.taken + r.taken, skipped: a.skipped + r.skipped, missed: a.missed + r.missed, pending: a.pending + r.pending, total: a.total + r.total }), { taken: 0, skipped: 0, missed: 0, pending: 0, total: 0 });
  return { ...t, percent: t.total ? Math.round((t.taken / t.total) * 100) : null };
}

/** Units a medicine uses per day on average. */
export function dailyUse(m: Pick<MedicineLike, 'times' | 'daysOfWeek' | 'doseQuantity'>): number {
  const perDay = asTimes(m.times).length * (m.doseQuantity > 0 ? m.doseQuantity : 1);
  const days = asDays(m.daysOfWeek).length || 7;
  return (perDay * days) / 7;
}

/** Days of stock left, null when stock is not tracked or nothing is used. */
export function daysLeft(m: MedicineLike): number | null {
  if (m.stockQuantity === null || m.stockQuantity === undefined) return null;
  const use = dailyUse(m);
  if (use <= 0) return null;
  return Math.max(0, Math.floor(m.stockQuantity / use));
}

/** Low when stock is at the threshold, or under a week's supply by default. */
export function isLowStock(m: MedicineLike): boolean {
  if (m.status !== 'ACTIVE' || m.stockQuantity === null || m.stockQuantity === undefined) return false;
  if (m.refillThreshold !== null && m.refillThreshold !== undefined) return m.stockQuantity <= m.refillThreshold;
  const left = daysLeft(m);
  return left !== null && left <= 7;
}

/** Why a day cannot be logged by this role, or null when it can. */
export function logDayProblem(day: string, today: string, role: CareRole): string | null {
  if (!isValidDay(day)) return 'Choose a valid date.';
  if (day > today) return 'You cannot mark something done in the future.';
  if (day < addDays(today, -BACKFILL_DAYS[role])) return `Entries older than ${BACKFILL_DAYS[role]} days cannot be changed.`;
  return null;
}
