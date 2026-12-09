import prisma from './prisma';
import logger from './logger';
import { StaffType, VerificationStatus } from '@prisma/client';
import { calculateHaversineDistance } from './pricing';
import { PushNotificationService } from './push-notification';
import { normaliseStaffGender, staffGenderWhere } from './staff-gender';

/**
 * Which staff types may serve each service type.
 *
 * Mirrors AdminController.SERVICE_STAFF_TYPES — the same rule that governs
 * manual assignment also governs who a new request is broadcast to.
 */
export const SERVICE_STAFF_TYPES: Record<string, StaffType[]> = {
  DOCTOR_VISIT: [StaffType.DOCTOR],
  NURSE_VISIT: [StaffType.NURSE],
  INJECTION: [StaffType.NURSE],
  PHYSIOTHERAPY: [StaffType.PHYSIOTHERAPIST],
  CARETAKER: [StaffType.CARETAKER],
  AMBULANCE: [StaffType.AMBULANCE_DRIVER],
  LAB_TEST: [StaffType.LAB_TECHNICIAN],
  MEDICINE_ORDER: [StaffType.DELIVERY_PARTNER, StaffType.PHARMACY_VENDOR],
  MEDICAL_EQUIPMENT: [StaffType.DELIVERY_PARTNER],
};

export interface BroadcastBooking {
  bookingNumber?: number | null;
  id: string;
  serviceType: string;
  startLocationLat?: number | null;
  startLocationLng?: number | null;
  amount?: number | string | null;
  scheduledAt?: Date | null;
  patientName?: string;
  patientPhone?: string;
  age?: number | string;
  gender?: string;
  concern?: string;
  address?: string;
  paymentMode?: string;
}

/**
 * Tells every eligible nearby provider about a new request.
 *
 * Deliberately database-driven rather than going through `dispatchBooking`,
 * which relies on Redis GEORADIUS: presence data is cached in Redis but the
 * authoritative `isOnline` flag and coordinates live on StaffProfile, so this
 * keeps working when the cache is unavailable.
 *
 * Each provider is matched against their own admin-governed `serviceRadiusKm`,
 * not one global constant.
 *
 * Never throws — a booking must not fail because a notification did.
 */
export async function broadcastNewBooking(booking: BroadcastBooking): Promise<number> {
  try {
    // The caller may have queued this broadcast just as payment failed or the
    // booking was cancelled. Never deliver a stale, unpaid online request.
    const current = await prisma.serviceBooking.findUnique({ where: { id: booking.id },
      select: { status: true, paymentMethod: true, isPaid: true, staffGenderPreference: true,
        paymentSplits: { where: { method: 'ONLINE' }, select: { status: true } } } });
    // Instant home visits are dispatched by admin only.
    const { InstantVisitService } = require('../modules/instant-visit/instant-visit.service');
    if (await InstantVisitService.isInstant(booking.id)) return 0;
    if (!current || current.status !== 'PENDING' ||
        (current.paymentMethod === 'ONLINE' && !current.isPaid) ||
        current.paymentSplits.some((split) => split.status !== 'PAID')) return 0;
    const staffTypes = SERVICE_STAFF_TYPES[booking.serviceType];
    if (!staffTypes || staffTypes.length === 0) {
      logger.warn(
        `Broadcast skipped for booking ${booking.id}: no staff type maps to "${booking.serviceType}".`
      );
      return 0;
    }

    if (booking.startLocationLat == null || booking.startLocationLng == null) {
      logger.warn(`Broadcast skipped for booking ${booking.id}: no coordinates.`);
      return 0;
    }

    // The patient's provider gender preference, read from the booking itself
    // (never the caller), so only matching providers ever hear of it.
    const genderPreference = normaliseStaffGender(current.staffGenderPreference);
    const candidates = await prisma.staffProfile.findMany({
      where: {
        staffType: { in: staffTypes },
        verificationStatus: VerificationStatus.APPROVED,
        isOnline: true,
        latitude: { not: null },
        longitude: { not: null },
        ...staffGenderWhere(genderPreference),
      },
      select: {
        userId: true,
        staffType: true,
        latitude: true,
        longitude: true,
        serviceRadiusKm: true,
      },
    });

    const inRange = candidates
      .map((s) => ({
        ...s,
        distanceKm: calculateHaversineDistance(
          s.latitude as number,
          s.longitude as number,
          booking.startLocationLat as number,
          booking.startLocationLng as number
        ),
      }))
      .filter((s) => s.distanceKm <= s.serviceRadiusKm)
      .sort((a, b) => a.distanceKm - b.distanceKm);

    if (inRange.length === 0) {
      logger.warn(
        `Broadcast for booking ${booking.id} (${booking.serviceType}) reached nobody: ` +
          `${candidates.length} online ${genderPreference ? genderPreference.toLowerCase() + ' ' : ''}${staffTypes.join('/')} but none within their own radius.`
      );
      return 0;
    }

    // Live socket push so an open app surfaces the request immediately, and an
    // FCM notification so a backgrounded one still hears about it.
    let io: any = null;
    let SOCKET_EVENTS: any = null;
    try {
      io = require('../config/socket').getIO();
      SOCKET_EVENTS = require('../modules/tracking/tracking.types').SOCKET_EVENTS;
    } catch (err) {
      logger.warn(`Broadcast socket unavailable for ${booking.id}: ${err}`);
    }

    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    await Promise.all(
      inRange.map(async (s) => {
        const distanceKm = s.distanceKm > 0 ? s.distanceKm.toFixed(2) : '0.0';

        if (io && SOCKET_EVENTS) {
          try {
            io.to(`staff_room_${s.userId}`).emit(SOCKET_EVENTS.DISPATCH_NEW_REQUEST, {
              bookingId: booking.id,
              serviceType: booking.serviceType,
              amount: booking.amount ?? 0,
              scheduledAt: (booking.scheduledAt ?? new Date()).toISOString(),
              distanceKm: Number(distanceKm),
              etaMinutes: Math.max(1, Math.round((s.distanceKm / 30) * 60)),
              patientName: booking.patientName || 'Patient',
              notes: booking.concern || '',
              expiresAt,
            });
          } catch (err) {
            logger.warn(`Socket emit failed for ${s.userId}: ${err}`);
          }
        }

        return PushNotificationService.sendBookingToUser(s.userId, {
          id: booking.id,
          patientName: booking.patientName || 'Patient',
          patientPhone: booking.patientPhone || '',
          age: booking.age ?? 0,
          gender: booking.gender || 'MALE',
          concern: booking.concern || booking.serviceType,
          consultationType: booking.serviceType,
          amount: booking.amount ?? 0,
          paymentMode: booking.paymentMode || 'COD',
          staffType: s.staffType,
          address: booking.address || 'Location provided in app',
          distanceKm,
        }).catch((err) =>
          logger.error(`Broadcast push to ${s.userId} failed: ${err.message}`)
        );
      })
    );

    logger.info(
      `Broadcast booking ${booking.id} (${booking.serviceType}) to ${inRange.length} ` +
        `${staffTypes.join('/')} provider(s).`
    );
    return inRange.length;
  } catch (err: any) {
    logger.error(`Broadcast failed for booking ${booking.id}: ${err.message}`);
    return 0;
  }
}

/** Pulls the patient-facing fields the apps pack into `notes` as JSON. */
export function parseBookingNotesForBroadcast(notes?: string | null): {
  patientName?: string;
  patientPhone?: string;
  age?: string | number;
  gender?: string;
  concern?: string;
  address?: string;
} {
  if (!notes) return {};
  const trimmed = notes.trim();
  if (!trimmed.startsWith('{')) return { concern: trimmed };
  try {
    const n = JSON.parse(trimmed);
    return {
      patientName: n.patientName,
      patientPhone: n.patientPhone,
      age: n.patientAge,
      gender: n.patientGender,
      concern: n.concern || n.mainConcern,
      address: n.address,
    };
  } catch {
    return {};
  }
}
