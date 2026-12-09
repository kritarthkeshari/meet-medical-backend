import prisma from './prisma';
import { doctorCallAllowed } from './doctor-call-policy';
import { resolveHomeCareCall } from './home-care-contact-policy';

/** Recheck live status for signalling; a socket may outlive its booking. */
export async function canAccessActiveCall(bookingId: string, userId: string): Promise<boolean> {
  if (!bookingId || !userId) return false;
  try {
    const doctor = await prisma.doctorBooking.findUnique({
      where: { id: bookingId },
      select: { status: true, patient: { select: { userId: true } },
        doctor: { select: { staffProfile: { select: { userId: true } } } } },
    });
    if (doctor) {
      const staffUserId = doctor.doctor?.staffProfile?.userId;
      return doctorCallAllowed(doctor.status, staffUserId) &&
        [doctor.patient.userId, staffUserId].includes(userId);
    }
    await resolveHomeCareCall(bookingId, userId);
    return true;
  } catch {
    return false;
  }
}
