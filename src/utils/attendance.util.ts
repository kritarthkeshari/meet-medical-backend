import prisma from './prisma';
import { BadRequestError } from './errors';

/**
 * Guard used before a multi-day booking may be marked COMPLETED.
 *
 * A booking with a daily-attendance plan (2+ attendance sessions) can only be
 * completed once every day's OTP has been verified with the patient. Bookings
 * with fewer than 2 sessions (single-visit or none) are unaffected and complete
 * through their normal flow.
 *
 * @throws BadRequestError listing the days still pending.
 */
export async function assertAttendanceComplete(bookingId: string): Promise<void> {
  // Sessions hang off either column depending on which table the booking lives
  // in. Matching only `bookingId` meant every multi-day *nursing request* found
  // zero sessions and sailed straight past this guard, so nurses could close a
  // plan with days still unverified.
  const sessions = await prisma.attendanceSession.findMany({
    where: {
      OR: [{ bookingId }, { nursingRequestId: bookingId }],
    },
    orderBy: { dayNumber: 'asc' },
  });

  // Only multi-day plans carry a daily-attendance requirement.
  if (sessions.length < 2) return;

  const pending = sessions.filter((s) => !s.isCompleted);
  if (pending.length > 0) {
    const days = pending.map((s) => s.dayNumber).join(', ');
    throw new BadRequestError(
      `Cannot mark this booking completed until every day's attendance is verified. ` +
        `Pending day(s): ${days}. Verify each day's OTP with the patient first.`
    );
  }
}

/**
 * Guard for the generic "set status COMPLETED" paths, which carry no OTP of
 * their own. A booking may only become COMPLETED once the patient's completion
 * OTP has been verified, and the record of that is the attendance session(s)
 * verified through the sessions/verify flow. With no verified session the
 * provider must close through the OTP close endpoint instead.
 *
 * @throws BadRequestError when no session exists or any day is unverified.
 */
export async function assertCompletionOtpVerified(bookingId: string): Promise<void> {
  const sessions = await prisma.attendanceSession.findMany({
    where: { OR: [{ bookingId }, { nursingRequestId: bookingId }] },
    select: { isCompleted: true },
  });
  if (sessions.length === 0 || sessions.some((s) => !s.isCompleted)) {
    throw new BadRequestError(
      'Verify the patient\'s completion OTP before completing this booking.'
    );
  }
}
