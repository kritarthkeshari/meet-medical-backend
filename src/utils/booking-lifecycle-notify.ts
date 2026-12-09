import prisma from './prisma';
import logger from './logger';
import { NotificationsService } from '../modules/notifications/notifications.service';

/**
 * Push notifications for the two schedule changes either side can make:
 * cancelling a booking, and moving it to a new time.
 *
 * Both were previously silent. A patient cancelling left the assigned provider
 * still driving to the visit, and a provider rescheduling left the patient
 * waiting at the original time — the change only surfaced if someone happened
 * to reopen the booking.
 *
 * Everything here is best effort: a booking must never fail because a
 * notification could not be delivered.
 */

/** Which side performed the change. The other side is the one that gets told. */
export type ActorSide = 'PATIENT' | 'STAFF' | 'ADMIN';

interface BookingParties {
  patientUserId: string | null;
  patientName: string;
  staffUserId: string | null;
  staffName: string;
  serviceLabel: string;
  scheduledAt: Date | null;
}

/**
 * Resolves a booking id to both sides, whichever of the three booking tables it
 * lives in. Returns null when the id matches nothing.
 */
async function resolveParties(bookingId: string): Promise<BookingParties | null> {
  const doctorBooking = await prisma.doctorBooking.findUnique({
    where: { id: bookingId },
    select: {
      scheduledAt: true,
      patient: { select: { user: { select: { id: true, name: true } } } },
      doctor: {
        select: { staffProfile: { select: { user: { select: { id: true, name: true } } } } },
      },
    },
  });
  if (doctorBooking) {
    let staffUser = doctorBooking.doctor?.staffProfile?.user ?? null;

    // A doctor booking exists twice under the same id: once in DoctorBooking and
    // once in ServiceBooking (see booking-sync.util.ts). The two can disagree —
    // DoctorBooking.doctorId is only filled in once the sync runs — so fall back
    // to the ServiceBooking row rather than reporting nobody to notify.
    if (!staffUser) {
      const twin = await prisma.serviceBooking.findUnique({
        where: { id: bookingId },
        select: { staff: { select: { user: { select: { id: true, name: true } } } } },
      });
      staffUser = twin?.staff?.user ?? null;
    }

    return {
      patientUserId: doctorBooking.patient?.user?.id ?? null,
      patientName: doctorBooking.patient?.user?.name ?? 'Patient',
      staffUserId: staffUser?.id ?? null,
      staffName: staffUser?.name ?? 'Your doctor',
      serviceLabel: 'Doctor consultation',
      scheduledAt: doctorBooking.scheduledAt,
    };
  }

  const serviceBooking = await prisma.serviceBooking.findUnique({
    where: { id: bookingId },
    select: {
      scheduledAt: true,
      serviceType: true,
      patient: { select: { user: { select: { id: true, name: true } } } },
      staff: { select: { user: { select: { id: true, name: true } } } },
    },
  });
  if (serviceBooking) {
    return {
      patientUserId: serviceBooking.patient?.user?.id ?? null,
      patientName: serviceBooking.patient?.user?.name ?? 'Patient',
      staffUserId: serviceBooking.staff?.user?.id ?? null,
      staffName: serviceBooking.staff?.user?.name ?? 'Your provider',
      serviceLabel: humanise(String(serviceBooking.serviceType)),
      scheduledAt: serviceBooking.scheduledAt,
    };
  }

  const nursingRequest = await prisma.nursingRequest.findUnique({
    where: { id: bookingId },
    select: {
      scheduledAt: true,
      // NursingRequest has no serviceType column — the human label lives on the
      // linked catalogue entry.
      nursingService: { select: { name: true } },
      patient: { select: { user: { select: { id: true, name: true } } } },
      nurse: { select: { user: { select: { id: true, name: true } } } },
    },
  });
  if (nursingRequest) {
    return {
      patientUserId: nursingRequest.patient?.user?.id ?? null,
      patientName: nursingRequest.patient?.user?.name ?? 'Patient',
      staffUserId: nursingRequest.nurse?.user?.id ?? null,
      staffName: nursingRequest.nurse?.user?.name ?? 'Your provider',
      serviceLabel: nursingRequest.nursingService?.name?.trim() || 'Nursing care',
      scheduledAt: nursingRequest.scheduledAt,
    };
  }

  return null;
}

/** NURSE_VISIT becomes "Nurse visit". */
function humanise(value: string): string {
  const words = value.replace(/_/g, ' ').toLowerCase().trim();
  if (!words) return 'Booking';
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Renders the time the way both apps display it. */
function formatWhen(date: Date | null): string {
  if (!date) return 'the scheduled time';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Kolkata',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/**
 * Picks the recipients — always the side that did *not* make the change. An
 * admin acting on a booking notifies both sides.
 */
function recipientsFor(parties: BookingParties, actor: ActorSide): string[] {
  if (actor === 'PATIENT') return parties.staffUserId ? [parties.staffUserId] : [];
  if (actor === 'STAFF') return parties.patientUserId ? [parties.patientUserId] : [];
  return [parties.patientUserId, parties.staffUserId].filter((id): id is string => !!id);
}

async function push(
  userId: string,
  data: Record<string, string>,
  title: string,
  body: string
): Promise<void> {
  try {
    await NotificationsService.sendCustomNotification(userId, data, 'high', '3600s', {
      title,
      body,
    });
  } catch (err: any) {
    logger.error(`Booking lifecycle push to ${userId} failed: ${err.message}`);
  }
}

/**
 * Keeps a record of a cancellation or reschedule.
 *
 * Every cancel and reschedule path, in every booking table, already comes
 * through the two notifiers below — so recording here is the one place that
 * cannot be missed by a route added later. Best effort: a failure to record
 * must never stop the other side from being told.
 */
async function recordBookingEvent(event: {
  bookingId: string;
  kind: 'CANCELLED' | 'RESCHEDULED';
  actor: ActorSide;
  reason?: string | null;
  fromAt?: Date | null;
  toAt?: Date | null;
}): Promise<void> {
  try {
    await prisma.bookingEvent.create({
      data: {
        bookingId: event.bookingId,
        kind: event.kind,
        actor: event.actor,
        reason: event.reason?.trim() ? event.reason.trim().slice(0, 1000) : null,
        fromAt: event.fromAt ?? null,
        toAt: event.toAt ?? null,
      },
    });
  } catch (err: any) {
    logger.error(`Could not record ${event.kind} for ${event.bookingId}: ${err.message}`);
  }
}

/** Tells the other side that a booking was cancelled. */
export async function notifyBookingCancelled(params: {
  bookingId: string;
  actor: ActorSide;
  reason?: string | null;
}): Promise<void> {
  await recordBookingEvent({
    bookingId: params.bookingId,
    kind: 'CANCELLED',
    actor: params.actor,
    reason: params.reason,
  });
  try {
    const { bookingId, actor, reason } = params;
    const parties = await resolveParties(bookingId);
    if (!parties) return;

    const actorName =
      actor === 'PATIENT'
        ? parties.patientName
        : actor === 'STAFF'
          ? parties.staffName
          : 'Docnity';
    const when = formatWhen(parties.scheduledAt);
    const service = parties.serviceLabel.toLowerCase();
    const because = reason ? ` Reason: ${reason}` : '';

    for (const userId of recipientsFor(parties, actor)) {
      const forPatient = userId === parties.patientUserId;
      await push(
        userId,
        {
          type: 'BOOKING_CANCELLED',
          bookingId,
          serviceLabel: parties.serviceLabel,
          scheduledAt: parties.scheduledAt?.toISOString() ?? '',
          cancelledBy: actor,
          actorName,
          reason: reason ?? '',
        },
        'Booking cancelled',
        forPatient
          ? `${actorName} cancelled your ${service} on ${when}.${because}`
          : `${actorName} cancelled the ${service} scheduled for ${when}.${because}`
      );
    }
  } catch (err: any) {
    logger.error(`notifyBookingCancelled failed for ${params.bookingId}: ${err.message}`);
  }
}

/** Tells the other side that a booking moved to a new time. */
export async function notifyBookingRescheduled(params: {
  bookingId: string;
  actor: ActorSide;
  newScheduledAt: Date;
  /** The time it moved from. Callers have it before they update the row. */
  previousScheduledAt?: Date | null;
}): Promise<void> {
  await recordBookingEvent({
    bookingId: params.bookingId,
    kind: 'RESCHEDULED',
    actor: params.actor,
    fromAt: params.previousScheduledAt ?? null,
    toAt: params.newScheduledAt,
  });
  try {
    const { bookingId, actor, newScheduledAt } = params;
    const parties = await resolveParties(bookingId);
    if (!parties) return;

    const actorName =
      actor === 'PATIENT'
        ? parties.patientName
        : actor === 'STAFF'
          ? parties.staffName
          : 'Docnity';
    const when = formatWhen(newScheduledAt);

    for (const userId of recipientsFor(parties, actor)) {
      await push(
        userId,
        {
          type: 'BOOKING_RESCHEDULED',
          bookingId,
          serviceLabel: parties.serviceLabel,
          scheduledAt: newScheduledAt.toISOString(),
          rescheduledBy: actor,
          actorName,
        },
        'Booking rescheduled',
        `${actorName} moved the ${parties.serviceLabel.toLowerCase()} to ${when}.`
      );
    }
  } catch (err: any) {
    logger.error(`notifyBookingRescheduled failed for ${params.bookingId}: ${err.message}`);
  }
}
