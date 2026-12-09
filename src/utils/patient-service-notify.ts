import prisma from './prisma';
import logger from './logger';
import { bookingReferenceById } from './booking-reference';
import { PushNotificationService } from './push-notification';

/** Best-effort inbox + push delivery after the service change is committed. */
export async function notifyPatientServiceUpdate(
  patientId: string, service: string, referenceId: string, status: string,
): Promise<void> {
  try {
    const patient = await prisma.patientProfile.findUnique({ where: { id: patientId }, select: { userId: true } });
    if (!patient) return;
    const state = status.toLowerCase().replace(/_/g, ' ');
    await PushNotificationService.sendToUser(
      patient.userId,
      `${service} update`,
      `Your ${service.toLowerCase()} (${await bookingReferenceById(referenceId)}) is now ${state}.`,
      { type: 'SERVICE_UPDATE', service, bookingId: referenceId, status },
    );
  } catch (error) {
    logger.error(`Could not record ${service} notification for ${referenceId}: ${(error as Error).message}`);
  }
}
