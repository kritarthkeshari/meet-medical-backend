import prisma from './prisma';
import { BookingStatus, PaymentStatus, NursingRequestStatus } from '@prisma/client';
import logger from './logger';
import { onBookingReleased, onBookingStatus } from '../modules/admin-notifications/admin-notifications.hooks';

/**
 * Release an assigned booking back to the pool instead of cancelling it: clears
 * the provider assignment and resets the status to PENDING so it can be
 * re-broadcast and the patient can reassign / wait for another professional.
 *
 * Used when the *assigned provider* drops a booking — the visit isn't dead, it
 * just needs someone else. (A patient-initiated cancel still ends the booking.)
 */
export async function releaseBooking(bookingId: string): Promise<void> {
  try {
    const [doc, sb, nr] = await Promise.all([
      prisma.doctorBooking.findUnique({ where: { id: bookingId }, select: { id: true } }),
      prisma.serviceBooking.findUnique({ where: { id: bookingId }, select: { id: true } }),
      prisma.nursingRequest.findUnique({ where: { id: bookingId }, select: { id: true } }),
    ]);

    if (doc) {
      await prisma.doctorBooking.update({
        where: { id: bookingId },
        data: { status: BookingStatus.PENDING, doctorId: null },
      });
    }
    if (sb) {
      await prisma.serviceBooking.update({
        where: { id: bookingId },
        data: { status: BookingStatus.PENDING, staffId: null },
      });
    }
    if (nr) {
      await prisma.nursingRequest.update({
        where: { id: bookingId },
        data: { status: NursingRequestStatus.PENDING, nurseId: null },
      });
    }
    logger.info(`Booking ${bookingId} released back to PENDING (provider dropped it).`);
    onBookingReleased(bookingId);
    // Lazy: the instant visit service itself depends on this module.
    await require('../modules/instant-visit/instant-visit.service').InstantVisitService.onBookingReleased(bookingId);
  } catch (error) {
    logger.error(`releaseBooking error for ${bookingId}: ${(error as Error).message}`);
    throw error;
  }
}

export async function syncBookingStatus(bookingId: string, status: BookingStatus) {
  // Every booking flow reports its status changes through here, which makes it
  // the one place the back office can hear about all of them. Fire-and-forget,
  // and de-duplicated inside, so a status synced twice is reported once.
  onBookingStatus(bookingId, status);
  if (status === BookingStatus.CANCELLED) {
    await require('../modules/instant-visit/instant-visit.service').InstantVisitService.onBookingCancelled(bookingId);
  }

  try {
    // 1. Sync from ServiceBooking to DoctorBooking
    const serviceBooking = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
      include: { staff: { include: { doctorProfile: true } } }
    });

    if (serviceBooking) {
      const docBooking = await prisma.doctorBooking.findUnique({ where: { id: bookingId } });
      if (docBooking) {
        const doctorProfileId = serviceBooking.staff?.doctorProfile?.id || null;
        if (docBooking.status !== status || docBooking.doctorId !== doctorProfileId) {
          await prisma.doctorBooking.update({
            where: { id: bookingId },
            data: {
              status,
              ...(doctorProfileId && { doctorId: doctorProfileId })
            }
          });
          logger.info(`Sync: Synced DoctorBooking ${bookingId} status to ${status} and doctorId to ${doctorProfileId}`);
        }
      }
    }

    // 2. Sync from DoctorBooking to ServiceBooking
    const docBooking = await prisma.doctorBooking.findUnique({
      where: { id: bookingId },
      include: { doctor: true }
    });

    if (docBooking) {
      const serviceBooking = await prisma.serviceBooking.findUnique({ where: { id: bookingId } });
      if (serviceBooking) {
        const staffProfileId = docBooking.doctor?.staffProfileId || null;
        if (serviceBooking.status !== status || serviceBooking.staffId !== staffProfileId) {
          await prisma.serviceBooking.update({
            where: { id: bookingId },
            data: {
              status,
              ...(staffProfileId && { staffId: staffProfileId })
            }
          });
          logger.info(`Sync: Synced ServiceBooking ${bookingId} status to ${status} and staffId to ${staffProfileId}`);
        }
      }
    }
  } catch (error) {
    logger.error(`Sync error: Failed to sync status for booking ${bookingId}: ${(error as Error).message}`);
  }
}

export async function syncBookingPayment(bookingId: string, isPaid: boolean, paymentStatus: PaymentStatus, razorpayPaymentId?: string) {
  try {
    // 1. Check if DoctorBooking exists
    const docBooking = await prisma.doctorBooking.findUnique({ where: { id: bookingId } });
    if (docBooking && (docBooking.isPaid !== isPaid || docBooking.paymentStatus !== paymentStatus)) {
      await prisma.doctorBooking.update({
        where: { id: bookingId },
        data: {
          isPaid,
          paymentStatus,
          ...(razorpayPaymentId && { razorpayPaymentId })
        }
      });
      logger.info(`Sync: Synced DoctorBooking ${bookingId} payment details`);
    }

    // 2. Check if ServiceBooking exists
    const serviceBooking = await prisma.serviceBooking.findUnique({ where: { id: bookingId } });
    if (serviceBooking && (serviceBooking.isPaid !== isPaid || serviceBooking.paymentStatus !== paymentStatus)) {
      await prisma.serviceBooking.update({
        where: { id: bookingId },
        data: {
          isPaid,
          paymentStatus,
          ...(razorpayPaymentId && { razorpayPaymentId })
        }
      });
      logger.info(`Sync: Synced ServiceBooking ${bookingId} payment details`);
    }
  } catch (error) {
    logger.error(`Sync error: Failed to sync payment for booking ${bookingId}: ${(error as Error).message}`);
  }
}

export async function syncBookingSchedule(bookingId: string, scheduledAt: Date) {
  try {
    const docBooking = await prisma.doctorBooking.findUnique({ where: { id: bookingId } });
    if (docBooking && docBooking.scheduledAt.getTime() !== scheduledAt.getTime()) {
      await prisma.doctorBooking.update({
        where: { id: bookingId },
        data: { scheduledAt }
      });
      logger.info(`Sync: Synced DoctorBooking ${bookingId} scheduledAt to ${scheduledAt.toISOString()}`);
    }

    const serviceBooking = await prisma.serviceBooking.findUnique({ where: { id: bookingId } });
    if (serviceBooking && serviceBooking.scheduledAt.getTime() !== scheduledAt.getTime()) {
      await prisma.serviceBooking.update({
        where: { id: bookingId },
        data: { scheduledAt }
      });
      logger.info(`Sync: Synced ServiceBooking ${bookingId} scheduledAt to ${scheduledAt.toISOString()}`);
    }
    
    const nrBooking = await prisma.nursingRequest.findUnique({ where: { id: bookingId } });
    if (nrBooking && nrBooking.scheduledAt.getTime() !== scheduledAt.getTime()) {
      await prisma.nursingRequest.update({
        where: { id: bookingId },
        data: { scheduledAt }
      });
      logger.info(`Sync: Synced NursingRequest ${bookingId} scheduledAt to ${scheduledAt.toISOString()}`);
    }
  } catch (error) {
    logger.error(`Sync error: Failed to sync schedule for booking ${bookingId}: ${(error as Error).message}`);
  }
}
