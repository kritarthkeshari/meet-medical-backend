import { randomUUID } from 'crypto';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { NotificationsService } from './notifications.service';
import { planBookingReminders, PlannedReminder, ReminderBooking, REMINDER_ACTIVE_STATUSES } from './booking-reminder-plan';

const DAY = 86_400_000;
const PAGE_SIZE = 100;
let timer: ReturnType<typeof setInterval> | null = null;
let running: Promise<void> | null = null;
let missingSchemaLogged = false;

function normalize(kind: ReminderBooking['kind'], row: any): ReminderBooking {
  let notes: any = {};
  if (kind === 'service' && row.notes) { try { notes = JSON.parse(row.notes) ?? {}; } catch { /* legacy free text */ } }
  const provider = kind === 'doctor' ? row.doctor?.staffProfile : kind === 'nursing' ? row.nurse : kind === 'lab' ? row.vendor : row.staff;
  return { id: row.id, kind, status: row.status, scheduledAt: row.scheduledAt,
    patientUserId: row.patient.userId, providerUserId: provider?.userId,
    staffType: kind === 'doctor' ? 'DOCTOR' : kind === 'lab' ? 'LAB' : provider?.staffType,
    label: kind === 'doctor' ? 'Doctor consultation' : kind === 'lab' ? 'Lab test' : row.nursingService?.name ?? String(row.serviceType ?? 'Care visit').replace(/_/g, ' '),
    attendance: row.attendanceSessions ?? [], hasAttendance: (row._count?.attendanceSessions ?? 0) > 0,
    visitDates: row.visitDates ?? (Array.isArray(notes.visitDates) ? notes.visitDates.map((d: string) => new Date(d)).filter((d: Date) => !Number.isNaN(d.getTime())) : []), visitTimes: Array.isArray(row.visitTimes ?? notes.visitTimes) ? (row.visitTimes ?? notes.visitTimes).filter((t: unknown) => typeof t === 'string') : [] };
}
const patient = { select: { userId: true } };
function source(kind: ReminderBooking['kind']): any {
  return kind === 'doctor' ? prisma.doctorBooking : kind === 'nursing' ? prisma.nursingRequest : kind === 'lab' ? prisma.labTestBooking : prisma.serviceBooking;
}
function includes(kind: ReminderBooking['kind'], from: Date, to: Date): any {
  if (kind === 'doctor') return { patient, doctor: { select: { staffProfile: { select: { userId: true } } } } };
  if (kind === 'lab') return { patient, vendor: { select: { userId: true } } };
  return { patient, [kind === 'nursing' ? 'nurse' : 'staff']: { select: { userId: true, staffType: true } },
    ...(kind === 'nursing' ? { nursingService: { select: { name: true } } } : {}),
    attendanceSessions: { where: { date: { gte: from, lte: to } }, select: { id: true, date: true, dayNumber: true, isCompleted: true } },
    _count: { select: { attendanceSessions: true } } };
}

/** Lease in PostgreSQL so concurrent EC2 workers and restarts do not duplicate reminders. */
export async function deliverBookingReminder(reminder: PlannedReminder, now: Date): Promise<void> {
  const token = randomUUID();
  const leaseUntil = new Date(now.getTime() + 5 * 60_000);
  const claimed = await prisma.$queryRaw<Array<{ id: string }>>`
    INSERT INTO "booking_reminder_deliveries" ("id", "leaseToken", "leaseUntil", "nextAttemptAt")
    VALUES (${reminder.id}, ${token}, ${leaseUntil}, ${now})
    ON CONFLICT ("id") DO UPDATE SET "leaseToken" = EXCLUDED."leaseToken", "leaseUntil" = EXCLUDED."leaseUntil", "attempts" = "booking_reminder_deliveries"."attempts" + 1
    WHERE "booking_reminder_deliveries"."sentAt" IS NULL AND "booking_reminder_deliveries"."leaseUntil" <= ${now}
      AND "booking_reminder_deliveries"."nextAttemptAt" <= ${now}
    RETURNING "id"`;
  if (!claimed.length) return;
  try {
    // Recheck assignment, cancellation/reschedule and today's attendance just before delivery.
    const from = new Date(now.getTime() - DAY); const to = new Date(now.getTime() + 2 * DAY);
    const fresh = await source(reminder.kind).findUnique({ where: { id: reminder.bookingId }, include: includes(reminder.kind, from, to) });
    if (!fresh || !planBookingReminders(normalize(reminder.kind, fresh), now).some(item => item.id === reminder.id)) {
      await prisma.$executeRaw`UPDATE "booking_reminder_deliveries" SET "sentAt" = ${now} WHERE "id" = ${reminder.id} AND "leaseToken" = ${token}`;
      return;
    }
    await prisma.notification.upsert({ where: { id: reminder.id }, create: {
      id: reminder.id, userId: reminder.userId, title: reminder.title, body: reminder.body, data: JSON.stringify(reminder.data),
    }, update: {} });
    const response = await NotificationsService.sendCustomNotification(reminder.userId, reminder.data, 'high', '21600s', undefined, { persistInbox: false });
    const transient = (response as any).errorCodes?.some((code: string) => !['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'].includes(code));
    if (transient) throw new Error('Push delivery temporarily failed');
    await prisma.$executeRaw`UPDATE "booking_reminder_deliveries" SET "sentAt" = ${now} WHERE "id" = ${reminder.id} AND "leaseToken" = ${token}`;
  } catch (error) {
    const retryAt = new Date(now.getTime() + 5 * 60_000);
    await prisma.$executeRaw`UPDATE "booking_reminder_deliveries" SET "leaseUntil" = ${now}, "nextAttemptAt" = ${retryAt} WHERE "id" = ${reminder.id} AND "leaseToken" = ${token}`;
    logger.error(`[booking-reminders] Retry pending for ${reminder.id}: ${(error as Error).message}`);
  }
}

async function run(now: Date): Promise<void> {
  try {
    const [schema] = await prisma.$queryRaw<Array<{ ready: boolean }>>`SELECT to_regclass('public.booking_reminder_deliveries') IS NOT NULL AS ready`;
    if (!schema?.ready) {
      if (!missingSchemaLogged) logger.warn('[booking-reminders] Apply migration 202610290001_booking_reminder_deliveries to enable upcoming-visit reminders.');
      missingSchemaLogged = true;
      return;
    }
    missingSchemaLogged = false;
    const from = new Date(now.getTime() - DAY); const to = new Date(now.getTime() + 2 * DAY);
    for (const kind of ['doctor', 'service', 'nursing', 'lab'] as const) {
      let cursor: string | undefined;
      for (;;) {
        const home = kind === 'nursing' || kind === 'service';
        const where = { status: { in: REMINDER_ACTIVE_STATUSES.filter(s => kind === 'nursing' || s !== 'NURSE_ASSIGNED') },
          OR: [{ scheduledAt: { gte: from, lte: to } }, ...(home ? [{ attendanceSessions: { some: { date: { gte: from, lte: to }, isCompleted: false } } }] : []),
            ...(kind === 'nursing' ? [{ visitDates: { isEmpty: false }, attendanceSessions: { none: {} } }] : []),
            ...(kind === 'service' ? [{ notes: { not: null }, attendanceSessions: { none: {} } }] : [])] };
        const rows = await source(kind).findMany({ where, include: includes(kind, from, to), take: PAGE_SIZE, orderBy: { id: 'asc' }, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
        for (const row of rows) for (const reminder of planBookingReminders(normalize(kind, row), now)) {
          await deliverBookingReminder(reminder, now);
        }
        if (rows.length < PAGE_SIZE) break;
        cursor = rows[rows.length - 1].id;
      }
    }
    // Keep deduplication beyond the app inbox's seven-day retention.
    const cutoff = new Date(now.getTime() - 90 * DAY);
    await prisma.$executeRaw`DELETE FROM "booking_reminder_deliveries" WHERE "createdAt" < ${cutoff}`;
  } catch (error) { logger.error(`[booking-reminders] Worker failed: ${(error as Error).message}`); }
}
export function flushBookingReminders(now = new Date()): Promise<void> {
  if (running) return running;
  running = run(now).finally(() => { running = null; });
  return running;
}
export function startBookingReminders(): void {
  if (timer) return;
  void flushBookingReminders();
  timer = setInterval(() => { void flushBookingReminders(); }, 60_000);
  timer.unref?.();
}
export async function stopBookingReminders(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  await running;
}
