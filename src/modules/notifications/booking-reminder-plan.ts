import { createHash } from 'crypto';

const HOUR = 3_600_000;
const IST = 330 * 60_000;
export const REMINDER_ACTIVE_STATUSES = ['ACCEPTED', 'NURSE_ASSIGNED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'];
export type ReminderBooking = {
  id: string; kind: 'doctor' | 'service' | 'nursing' | 'lab'; status: string;
  scheduledAt: Date; patientUserId: string; providerUserId?: string | null;
  staffType?: string; label: string;
  attendance: { id: string; date: Date; dayNumber: number; isCompleted: boolean }[];
  hasAttendance?: boolean; visitDates?: Date[]; visitTimes?: string[];
};
export type PlannedReminder = {
  id: string; userId: string; bookingId: string; kind: ReminderBooking['kind'];
  visitAt: Date; slot: string; title: string; body: string; data: Record<string, string>;
};
const dateKey = (date: Date) => date.toISOString().slice(0, 10);
const localKey = (date: Date) => dateKey(new Date(date.getTime() + IST));
const localTime = (date: Date) => new Date(date.getTime() + IST).toISOString().slice(11, 16);
function visitTime(date: string, time: string): Date | null {
  const match = time.trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if (!match) return null;
  let hour = Number(match[1]); const minute = Number(match[2]);
  if (minute > 59 || hour > (match[3] ? 12 : 23) || (match[3] && hour < 1)) return null;
  if (match[3]) hour = hour % 12 + (match[3].toUpperCase() === 'PM' ? 12 : 0);
  const value = new Date(`${date}T${String(hour).padStart(2, '0')}:${match[2]}:00+05:30`);
  return Number.isNaN(value.getTime()) ? null : value;
}
export function planBookingReminders(booking: ReminderBooking, now: Date): PlannedReminder[] {
  if (!REMINDER_ACTIVE_STATUSES.includes(booking.status) || !booking.providerUserId) return [];
  const visits: { at: Date; key: string; day?: number }[] = [];
  const times = (booking.visitTimes ?? []).filter(time => visitTime('2026-01-01', time) !== null);
  if (!times.length) times.push(localTime(booking.scheduledAt));
  if (booking.hasAttendance || booking.attendance.length) {
    for (const session of booking.attendance) {
      if (session.isCompleted) continue;
      for (const time of times) {
        const at = visitTime(dateKey(session.date), time);
        if (at) visits.push({ at, key: session.id, day: session.dayNumber });
      }
    }
  } else if (booking.visitDates?.length) {
    for (const date of booking.visitDates) for (const time of times) {
      const at = visitTime(dateKey(date), time);
      if (at) visits.push({ at, key: dateKey(date) });
    }
  } else visits.push({ at: booking.scheduledAt, key: 'single' });
  const result: PlannedReminder[] = [];
  const unique = new Set<string>();
  for (const visit of visits) {
    const remaining = (visit.at.getTime() - now.getTime()) / HOUR;
    let slot: string | undefined;
    if (remaining > 12 && remaining <= 24) slot = '24h';
    else if (remaining > 6 && remaining <= 12) slot = '12h';
    else if (remaining > 0 && remaining <= 6) slot = '6h';
    const dueToday = remaining <= 0 && localKey(visit.at) === localKey(now);
    if (!slot && dueToday) slot = `due-${Math.floor(-remaining / 6)}`;
    if (!slot) continue;
    const when = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(visit.at);
    const recipients = dueToday ? [booking.providerUserId] : [booking.patientUserId, booking.providerUserId];
    for (const userId of new Set(recipients)) {
      const key = `${booking.kind}:${booking.id}:${visit.key}:${visit.at.toISOString()}:${slot}:${userId}`;
      if (unique.has(key)) continue;
      unique.add(key);
      const digest = createHash('sha256').update(`booking-reminder:${key}`).digest('hex');
      const id = `${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-a${digest.slice(17,20)}-${digest.slice(20,32)}`;
      const title = dueToday ? (booking.hasAttendance || booking.attendance.length ? 'Today’s booking attendance is pending' : 'Today’s booking is pending') : 'Upcoming booking reminder';
      const body = dueToday ? `${booking.label} was scheduled for ${when}. ${booking.hasAttendance || booking.attendance.length ? 'Complete today’s attendance after the visit.' : 'Update the visit status after providing the service.'}` : `${booking.label}${visit.day ? ` (day ${visit.day})` : ''} is booked for ${when}. Please be ready for the visit.`;
      const data = { type: 'BOOKING_REMINDER', bookingId: booking.id, bookingType: booking.kind,
        staffType: booking.staffType ?? '', role: booking.staffType ?? '', visitAt: visit.at.toISOString(),
        dayNumber: visit.day?.toString() ?? '', reminderSlot: slot, notificationId: id, title, body };
      result.push({ id, userId, bookingId: booking.id, kind: booking.kind, visitAt: visit.at, slot, title, body, data });
    }
  }
  return result;
}
