import prisma from './prisma';
import logger from './logger';
import { bookingReferenceById } from './booking-reference';
import { PushNotificationService } from './push-notification';
import { notifyAdmins } from '../modules/admin-notifications/admin-notifications.service';

export interface AttendanceVerifiedInput {
  bookingId: string;
  isNursingRequest: boolean;
  dayNumber: number;
  /// Planned days for the booking, when known.
  totalDays?: number | null;
  /// The provider (staff user) who verified the day.
  staffUserId: string;
}

const titleCase = (value: string) =>
  value.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * A provider verified one day's attendance OTP: tell the patient (inbox +
 * push) and the back office.
 *
 * Fire-and-forget, called after the verification is committed. Never throws:
 * a notification problem must not undo or delay the attendance record.
 */
export function notifyAttendanceVerified(input: AttendanceVerifiedInput): void {
  void deliver(input).catch((error) =>
    logger.error(
      `[attendance-notify] Could not notify for ${input.bookingId} day ${input.dayNumber}: ${(error as Error).message}`,
    ),
  );
}

async function deliver(input: AttendanceVerifiedInput) {
  const { bookingId, isNursingRequest, dayNumber } = input;

  let patientUserId: string | null = null;
  let patientName = 'The patient';
  let service = 'care visit';
  // Physiotherapy is sold as a session package: N sessions within a validity.
  let unit = 'Day';

  if (isNursingRequest) {
    const nr = await prisma.nursingRequest.findUnique({
      where: { id: bookingId },
      select: {
        nursingService: { select: { name: true } },
        patient: { select: { userId: true, user: { select: { name: true } } } },
      },
    });
    if (!nr) return;
    patientUserId = nr.patient?.userId ?? null;
    patientName = nr.patient?.user?.name ?? patientName;
    service = nr.nursingService?.name ?? 'nursing care';
  } else {
    const sb = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
      select: {
        serviceType: true,
        patient: { select: { userId: true, user: { select: { name: true } } } },
      },
    });
    if (!sb) return;
    patientUserId = sb.patient?.userId ?? null;
    patientName = sb.patient?.user?.name ?? patientName;
    service = titleCase(String(sb.serviceType));
    if (String(sb.serviceType) === 'PHYSIOTHERAPY') unit = 'Session';
  }

  const staffUser = await prisma.user.findUnique({
    where: { id: input.staffUserId },
    select: { name: true },
  });
  const provider = staffUser?.name ?? 'Your care provider';
  const reference = await bookingReferenceById(bookingId);
  const total = input.totalDays && input.totalDays > 1 ? input.totalDays : null;
  const dayText = total ? `${unit} ${dayNumber} of ${total}` : `${unit} ${dayNumber}`;
  const allDone = total != null && dayNumber >= total;

  const tasks: Promise<unknown>[] = [];

  if (patientUserId) {
    tasks.push(
      PushNotificationService.sendToUser(
        patientUserId,
        `${dayText} attendance confirmed`,
        allDone
          ? `${provider} completed the final ${unit.toLowerCase()} of your ${service} (${reference}). All visits are now verified.`
          : `${provider} completed today’s ${service} visit (${reference}). ${dayText} is verified.`,
        {
          type: 'ATTENDANCE_VERIFIED',
          bookingId,
          dayNumber,
          totalDays: total,
        },
      ),
    );
  }

  tasks.push(
    notifyAdmins({
      eventKey: 'attendance.day_verified',
      title: `${dayText} attendance verified`,
      message: `${provider} verified ${dayText.toLowerCase()} of ${patientName}’s ${service}.`,
      entityType: isNursingRequest ? 'NursingRequest' : 'ServiceBooking',
      entityId: bookingId,
      reference,
      data: { dayNumber, totalDays: total, service, provider },
      dedupeKey: `attendance.day_verified:${bookingId}:${dayNumber}`,
    }),
  );

  await Promise.all(tasks);
}
