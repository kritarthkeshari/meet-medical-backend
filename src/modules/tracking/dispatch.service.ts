import { notifyPatientServiceUpdate } from '../../utils/patient-service-notify';
import prisma from '../../utils/prisma';
import { normaliseStaffGender, staffGenderWhere, staffMatchesPreference } from '../../utils/staff-gender';
import redis from '../../utils/redis';
import logger from '../../utils/logger';
import { getIO } from '../../config/socket';
import { calculateHaversineDistance } from '../../utils/pricing';
import { findNearbyStaff, calculateETA } from './tracking.service';
import { MAX_DISPATCH_RADIUS_KM } from '../locations/serviceability.config';
import {
  SOCKET_EVENTS,
  REDIS_KEYS,
  DispatchNewRequestEvent,
  DispatchAssignedEvent,
  DispatchRequestExpiredEvent,
  AmbulanceDispatchEvent,
} from './tracking.types';
import { BookingStatus, PaymentStatus, AmbulanceStatus } from '@prisma/client';
import { assertTakingNewWork } from '../providers/provider-status';

// Map booking service types to corresponding staff types
const SERVICE_TO_STAFF_MAP: Record<string, string> = {
  DOCTOR_VISIT: 'DOCTOR',
  NURSE_VISIT: 'NURSE',
  INJECTION: 'NURSE',
  PHYSIOTHERAPY: 'PHYSIOTHERAPIST',
  CARETAKER: 'CARETAKER',
};

// Dispatch offer timeout per staff member (ms)
const DISPATCH_OFFER_TIMEOUT_MS = 60_000; // 60 seconds

// Ambulance dispatch timeout — shorter for emergencies (ms)
const AMBULANCE_DISPATCH_TIMEOUT_MS = 30_000; // 30 seconds

// Active dispatch timers so they can be cancelled when someone accepts
const activeDispatchTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Main entry point for dispatching a paid booking to nearby staff.
 * Called when `booking_paid` event is emitted.
 */
export async function dispatchBooking(booking: any): Promise<void> {
  const staffType = SERVICE_TO_STAFF_MAP[booking.serviceType];
  if (!staffType) {
    logger.warn(`Dispatch: Unknown service type "${booking.serviceType}" for booking ${booking.id}`);
    return;
  }

  // Find nearby staff using Redis GEORADIUS
  let nearbyStaff = await findNearbyStaff(
    booking.startLocationLat,
    booking.startLocationLng,
    MAX_DISPATCH_RADIUS_KM, // coarse prefilter; each staff member is then matched against their own radius
    staffType
  );

  // A patient who asked for a provider of a given gender is offered only to
  // providers of that gender. Read from the stored booking, not the event.
  const stored = booking.id
    ? await prisma.serviceBooking.findUnique({ where: { id: booking.id }, select: { staffGenderPreference: true } })
    : null;
  const genderPreference = normaliseStaffGender(stored?.staffGenderPreference ?? booking.staffGenderPreference);
  if (genderPreference && nearbyStaff.length > 0) {
    const matching = await prisma.staffProfile.findMany({
      where: { userId: { in: nearbyStaff.map((s) => s.userId) }, ...staffGenderWhere(genderPreference) },
      select: { userId: true },
    });
    const allowed = new Set(matching.map((m) => m.userId));
    nearbyStaff = nearbyStaff.filter((s) => allowed.has(s.userId));
  }

  if (nearbyStaff.length === 0) {
    logger.warn(`Dispatch: No nearby ${staffType} found for booking ${booking.id}`);
    // Notify patient that no staff is available
    const io = getIO();
    const patientUserId = await getPatientUserId(booking.patientId);
    if (patientUserId) {
      io.to(`patient_room_${patientUserId}`).emit(SOCKET_EVENTS.DISPATCH_REQUEST_EXPIRED, {
        bookingId: booking.id,
        reason: 'No available healthcare providers found nearby. An admin will manually assign your request.',
      } as DispatchRequestExpiredEvent);
    }
    return;
  }

  logger.info(`Dispatch: Booking ${booking.id} (${booking.serviceType}) matched ${nearbyStaff.length} nearby ${staffType} within 10km.`);

  // Store the ordered queue of staff for tracking purposes
  const staffQueue = nearbyStaff.map((s) => s.userId);
  await redis.rpush(REDIS_KEYS.DISPATCH_OFFER_QUEUE(booking.id), ...staffQueue);
  await redis.expire(REDIS_KEYS.DISPATCH_OFFER_QUEUE(booking.id), 300); // TTL 5 min

  // Lock booking for dispatch broadcast (expires after timeout)
  await redis.set(REDIS_KEYS.DISPATCH_PENDING(booking.id), 'broadcasting', 'EX', 120);

  const io = getIO();
  const expiresAt = new Date(Date.now() + DISPATCH_OFFER_TIMEOUT_MS).toISOString();
  const patientName = await getPatientName(booking.patientId);

  // Pre-fetch patient details for push notifications
  const patient = await prisma.patientProfile.findUnique({
    where: { id: booking.patientId },
    select: { user: { select: { name: true, phone: true } } }
  });
  const pName = patient?.user?.name || patientName;
  const pPhone = patient?.user?.phone || '';
  let pAge: number | string = 0;
  let pGender = 'MALE';
  let pConcern = booking.notes || 'General Consultation';

  if (booking.notes) {
    try {
      const parsedNotes = JSON.parse(booking.notes);
      if (parsedNotes.patientAge) pAge = parsedNotes.patientAge;
      if (parsedNotes.patientGender) pGender = parsedNotes.patientGender.toUpperCase() === 'FEMALE' ? 'FEMALE' : parsedNotes.patientGender.toUpperCase() === 'OTHER' ? 'OTHER' : 'MALE';
      if (parsedNotes.concern) pConcern = parsedNotes.concern;
    } catch (_) {}
  }

  // Broadcast to ALL staff simultaneously (first come first served)
  for (const staff of nearbyStaff) {
    const etaMinutes = Math.max(1, Math.round((staff.distanceKm / 30) * 60));

    const payload: DispatchNewRequestEvent = {
      bookingId: booking.id,
      serviceType: booking.serviceType,
      amount: Number(booking.amount),
      scheduledAt: booking.scheduledAt?.toISOString?.() ?? new Date().toISOString(),
      distanceKm: Number(staff.distanceKm.toFixed(2)),
      etaMinutes,
      patientName,
      notes: booking.notes,
      expiresAt,
    };

    io.to(`staff_room_${staff.userId}`).emit(SOCKET_EVENTS.DISPATCH_NEW_REQUEST, payload);
    
    // Send push notification in case the app is closed/offline
    try {
      const { PushNotificationService } = require('../../utils/push-notification');
      await PushNotificationService.sendBookingToUser(staff.userId, {
        id: booking.id,
        patientName: pName,
        patientPhone: pPhone,
        age: pAge,
        gender: pGender,
        concern: pConcern,
        consultationType: booking.serviceType,
        amount: booking.amount,
        paymentMode: booking.paymentMode || 'COD',
        staffType,
        address: booking.startAddress || booking.pickupAddress || 'Location provided in app',
        distanceKm: staff.distanceKm > 0 ? staff.distanceKm.toFixed(2) : '0.0'
      });
    } catch (err) {
      logger.error(`Failed to send push notification to staff ${staff.userId}: ${(err as Error).message}`);
    }
  }

  logger.info(`Dispatch: Offered booking ${booking.id} to ${nearbyStaff.length} staff simultaneously`);

  // Set timeout to handle if NO ONE accepts the booking
  const timer = setTimeout(async () => {
    logger.debug(`Dispatch: Offer broadcast for booking ${booking.id} expired. No one accepted.`);
    await handleDispatchExpired(booking.id);
  }, DISPATCH_OFFER_TIMEOUT_MS);

  activeDispatchTimers.set(booking.id, timer);
}

/**
 * Handle staff accepting a dispatch offer.
 * Uses atomic checks to prevent race conditions.
 */
export async function handleStaffAcceptDispatch(
  staffUserId: string,
  bookingId: string
): Promise<{ success: boolean; message: string }> {
  const io = getIO();

  try {
    // 1. Verify staff profile exists and is approved
    const staffProfile = await prisma.staffProfile.findUnique({
      where: { userId: staffUserId },
      include: { user: { select: { name: true, phone: true } } },
    });

    if (!staffProfile || staffProfile.verificationStatus !== 'APPROVED') {
      return { success: false, message: 'Staff profile not approved.' };
    }

    const staffPhone = staffProfile.user.phone;
    if (!staffPhone) return { success: false, message: 'A provider mobile number is required to accept a dispatch.' };

    await assertTakingNewWork({ staffProfileId: staffProfile.id });
    // 2. Atomically assign staff to booking (prevents race conditions)
    const updatedBooking = await prisma.$transaction(async (tx) => {
      const booking = await tx.serviceBooking.findUnique({
        where: { id: bookingId },
        include: {
          patient: {
            include: { user: { select: { id: true, name: true, phone: true } } },
          },
        },
      });

      if (!booking) throw new Error('Booking not found.');
      if (booking.status !== BookingStatus.PENDING) throw new Error('Booking is no longer available.');
      if (booking.staffId) throw new Error('Booking already assigned to another staff member.');
      if (!staffMatchesPreference(booking.staffGenderPreference, staffProfile.gender)) {
        throw new Error(`This patient asked for a ${String(booking.staffGenderPreference).toLowerCase()} provider, so this request is not available to you.`);
      }

      return tx.serviceBooking.update({
        where: { id: bookingId },
        data: {
          staffId: staffProfile.id,
          status: BookingStatus.ACCEPTED,
        },
        include: {
          patient: {
            include: { user: { select: { id: true, name: true, phone: true } } },
          },
        },
      });
    });

    // 3. Cancel any pending dispatch timers for this booking
    const existingTimer = activeDispatchTimers.get(bookingId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      activeDispatchTimers.delete(bookingId);
    }

    // 4. Clean up Redis dispatch state
    await redis.del(REDIS_KEYS.DISPATCH_PENDING(bookingId));
    await redis.del(REDIS_KEYS.DISPATCH_OFFER_QUEUE(bookingId));

    // 5. Calculate distance and ETA
    const staffLocation = await redis.geopos(REDIS_KEYS.STAFF_GEO, staffUserId);
    let distanceKm = 0;
    let etaMinutes = 0;
    if (staffLocation && staffLocation[0]) {
      distanceKm = calculateHaversineDistance(
        updatedBooking.startLocationLat,
        updatedBooking.startLocationLng,
        parseFloat(staffLocation[0][1]),
        parseFloat(staffLocation[0][0])
      );
      etaMinutes = Math.max(1, Math.round((distanceKm / 30) * 60));
    }

    // 6. Notify patient that a staff member has been assigned
    const patientUserId = updatedBooking.patient.user.id;
    const assignedPayload: DispatchAssignedEvent = {
      bookingId,
      staffName: staffProfile.user.name,
      staffPhone,
      staffType: staffProfile.staffType,
      distanceKm: Number(distanceKm.toFixed(2)),
      etaMinutes,
    };

    io.to(`patient_room_${patientUserId}`).emit(SOCKET_EVENTS.DISPATCH_ASSIGNED, assignedPayload);

    // 7. Store active booking reference in staff meta
    void notifyPatientServiceUpdate(updatedBooking.patientId, 'Service booking', bookingId, 'ACCEPTED');
    await redis.hset(REDIS_KEYS.STAFF_META(staffUserId), 'activeBookingId', bookingId);

    logger.info(`Dispatch: Staff ${staffUserId} accepted booking ${bookingId}. Patient ${patientUserId} notified.`);

    return { success: true, message: 'Booking accepted successfully.' };
  } catch (err) {
    const message = (err as Error).message;
    logger.warn(`Dispatch accept failed for ${staffUserId} / ${bookingId}: ${message}`);
    return { success: false, message };
  }
}

/**
 * Handle dispatch expiration when no staff accepts.
 */
async function handleDispatchExpired(bookingId: string): Promise<void> {
  const io = getIO();

  // Clean up
  activeDispatchTimers.delete(bookingId);
  await redis.del(REDIS_KEYS.DISPATCH_PENDING(bookingId));
  await redis.del(REDIS_KEYS.DISPATCH_OFFER_QUEUE(bookingId));

  // Get booking to find patient
  const booking = await prisma.serviceBooking.findUnique({
    where: { id: bookingId },
    select: { status: true, staffId: true, patientId: true },
  });

  // Only notify if booking is still unassigned
  if (booking && booking.status === BookingStatus.PENDING && !booking.staffId) {
    const patientUserId = await getPatientUserId(booking.patientId);
    if (patientUserId) {
      io.to(`patient_room_${patientUserId}`).emit(SOCKET_EVENTS.DISPATCH_REQUEST_EXPIRED, {
        bookingId,
        reason: 'No healthcare provider accepted the request in time. An admin will manually assign your booking.',
      } as DispatchRequestExpiredEvent);
    }

    logger.warn(`Dispatch: All offers expired for booking ${bookingId}. Manual admin assignment required.`);
  }
}

// Helpers 

async function getPatientName(patientProfileId: string): Promise<string> {
  const patient = await prisma.patientProfile.findUnique({
    where: { id: patientProfileId },
    select: { user: { select: { name: true } } },
  });
  return patient?.user?.name ?? 'Patient';
}

async function getPatientUserId(patientProfileId: string): Promise<string | null> {
  const patient = await prisma.patientProfile.findUnique({
    where: { id: patientProfileId },
    select: { userId: true },
  });
  return patient?.userId ?? null;
}

/**
 * Cleanup all active dispatch timers (call on server shutdown).
 */
export function clearAllDispatchTimers(): void {
  for (const [bookingId, timer] of activeDispatchTimers) {
    clearTimeout(timer);
  }
  activeDispatchTimers.clear();
  logger.info('All dispatch timers cleared.');
}

/**
 * Dispatch an ambulance booking — always broadcasts to ALL nearby AMBULANCE_DRIVER staff.
 * Called when `ambulance_requested` event is emitted.
 */
export async function dispatchAmbulance(booking: any): Promise<void> {
  const nearbyStaff = await findNearbyStaff(
    booking.pickupLat,
    booking.pickupLng,
    MAX_DISPATCH_RADIUS_KM, // coarse prefilter; per-driver radius applies inside findNearbyStaff
    'AMBULANCE_DRIVER'
  );

  if (nearbyStaff.length === 0) {
    logger.warn(`Ambulance Dispatch: No nearby AMBULANCE_DRIVER found for booking ${booking.id}`);
    const io = getIO();
    const patientUserId = await getPatientUserId(booking.patientId);
    if (patientUserId) {
      io.to(`patient_room_${patientUserId}`).emit(SOCKET_EVENTS.DISPATCH_REQUEST_EXPIRED, {
        bookingId: booking.id,
        reason: 'No ambulance drivers found nearby. An admin will manually assign your request.',
      } as DispatchRequestExpiredEvent);
    }
    return;
  }

  logger.info(`Ambulance Dispatch: Booking ${booking.id} matched ${nearbyStaff.length} nearby drivers within 15km.`);

  // Update status to DISPATCHED
  await prisma.ambulanceBooking.update({
    where: { id: booking.id },
    data: { status: AmbulanceStatus.DISPATCHED },
  });

  // Store queue for tracking
  const staffQueue = nearbyStaff.map((s) => s.userId);
  await redis.rpush(REDIS_KEYS.DISPATCH_OFFER_QUEUE(booking.id), ...staffQueue);
  await redis.expire(REDIS_KEYS.DISPATCH_OFFER_QUEUE(booking.id), 300); // TTL 5 min

  // Lock booking for dispatch
  await redis.set(REDIS_KEYS.DISPATCH_PENDING(booking.id), 'broadcasting', 'EX', 120);

  const io = getIO();
  const expiresAt = new Date(Date.now() + AMBULANCE_DISPATCH_TIMEOUT_MS).toISOString();
  const patientName = await getPatientName(booking.patientId);

  // Broadcast to ALL drivers simultaneously (emergency — first come first served)
  for (const staff of nearbyStaff) {
    const etaMinutes = Math.max(1, Math.round((staff.distanceKm / 40) * 60)); // 40km/h avg for ambulance

    const payload: AmbulanceDispatchEvent = {
      bookingId: booking.id,
      vehicleType: booking.vehicleType,
      amount: Number(booking.baseFare),
      pickupLat: booking.pickupLat,
      pickupLng: booking.pickupLng,
      pickupAddress: booking.pickupAddress,
      dropoffAddress: booking.dropoffAddress,
      distanceKm: Number(staff.distanceKm.toFixed(2)),
      etaMinutes,
      patientName,
      emergencyNotes: booking.emergencyNotes,
      expiresAt,
    };

    io.to(`staff_room_${staff.userId}`).emit(SOCKET_EVENTS.AMBULANCE_NEW_REQUEST, payload);

    // Send push notification in case the app is closed/offline
    try {
      const { PushNotificationService } = require('../../utils/push-notification');
      await PushNotificationService.sendToUser(
        staff.userId,
        'Emergency Ambulance Request',
        `New emergency ambulance request nearby.`
      );
    } catch (err) {
      logger.error(`Failed to send push notification to driver ${staff.userId}: ${(err as Error).message}`);
    }
  }

  // Set expiration timeout
  const timer = setTimeout(async () => {
    await handleAmbulanceDispatchExpired(booking.id);
  }, AMBULANCE_DISPATCH_TIMEOUT_MS);

  activeDispatchTimers.set(booking.id, timer);

  logger.info(`Ambulance Dispatch: Emergency broadcast sent to ${nearbyStaff.length} drivers for booking ${booking.id}`);
}

/**
 * Handle ambulance dispatch expiration when no driver accepts.
 */
async function handleAmbulanceDispatchExpired(bookingId: string): Promise<void> {
  const io = getIO();

  activeDispatchTimers.delete(bookingId);
  await redis.del(REDIS_KEYS.DISPATCH_PENDING(bookingId));
  await redis.del(REDIS_KEYS.DISPATCH_OFFER_QUEUE(bookingId));

  const booking = await prisma.ambulanceBooking.findUnique({
    where: { id: bookingId },
    select: { status: true, driverId: true, patientId: true },
  });

  if (booking && booking.status === AmbulanceStatus.DISPATCHED && !booking.driverId) {
    const patientUserId = await getPatientUserId(booking.patientId);
    if (patientUserId) {
      io.to(`patient_room_${patientUserId}`).emit(SOCKET_EVENTS.DISPATCH_REQUEST_EXPIRED, {
        bookingId,
        reason: 'No ambulance driver accepted in time. An admin will manually assign a driver.',
      } as DispatchRequestExpiredEvent);
    }

    logger.warn(`Ambulance Dispatch: All offers expired for booking ${bookingId}. Manual admin assignment required.`);
  }
}

/**
 * Handle driver accepting an ambulance dispatch.
 */
export async function handleDriverAcceptAmbulance(
  driverUserId: string,
  bookingId: string
): Promise<{ success: boolean; message: string }> {
  const io = getIO();

  try {
    const staffProfile = await prisma.staffProfile.findUnique({
      where: { userId: driverUserId },
      include: { user: { select: { name: true, phone: true } } },
    });

    if (!staffProfile || staffProfile.verificationStatus !== 'APPROVED') {
      return { success: false, message: 'Driver profile not approved.' };
    }

    if (staffProfile.staffType !== 'AMBULANCE_DRIVER') {
      return { success: false, message: 'Only ambulance drivers can accept ambulance dispatches.' };
    }

    const staffPhone = staffProfile.user.phone;
    if (!staffPhone) return { success: false, message: 'A provider mobile number is required to accept a dispatch.' };

    await assertTakingNewWork({ staffProfileId: staffProfile.id });
    // Atomically assign driver
    const updatedBooking = await prisma.$transaction(async (tx) => {
      const booking = await tx.ambulanceBooking.findUnique({
        where: { id: bookingId },
        include: {
          patient: {
            include: { user: { select: { id: true, name: true, phone: true } } },
          },
        },
      });

      if (!booking) throw new Error('Ambulance booking not found.');
      if (booking.driverId) throw new Error('Booking already assigned to another driver.');
      if (booking.status !== AmbulanceStatus.DISPATCHED && booking.status !== AmbulanceStatus.REQUESTED) {
        throw new Error('Booking is no longer available.');
      }

      return tx.ambulanceBooking.update({
        where: { id: bookingId },
        data: {
          driverId: staffProfile.id,
          status: AmbulanceStatus.DRIVER_ASSIGNED,
          driverAssignedAt: new Date(),
        },
        include: {
          patient: {
            include: { user: { select: { id: true, name: true, phone: true } } },
          },
        },
      });
    });

    // Cancel pending timers
    const existingTimer = activeDispatchTimers.get(bookingId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      activeDispatchTimers.delete(bookingId);
    }

    // Clean up Redis
    await redis.del(REDIS_KEYS.DISPATCH_PENDING(bookingId));
    await redis.del(REDIS_KEYS.DISPATCH_OFFER_QUEUE(bookingId));

    // Calculate ETA
    const staffLocation = await redis.geopos(REDIS_KEYS.STAFF_GEO, driverUserId);
    let distanceKm = 0;
    let etaMinutes = 0;
    if (staffLocation && staffLocation[0]) {
      distanceKm = calculateHaversineDistance(
        updatedBooking.pickupLat,
        updatedBooking.pickupLng,
        parseFloat(staffLocation[0][1]),
        parseFloat(staffLocation[0][0])
      );
      etaMinutes = Math.max(1, Math.round((distanceKm / 40) * 60));
    }

    // Notify patient
    const patientUserId = updatedBooking.patient.user.id;
    const assignedPayload: DispatchAssignedEvent = {
      bookingId,
      staffName: staffProfile.user.name,
      staffPhone,
      staffType: staffProfile.staffType,
      distanceKm: Number(distanceKm.toFixed(2)),
      etaMinutes,
    };

    io.to(`patient_room_${patientUserId}`).emit(SOCKET_EVENTS.DISPATCH_ASSIGNED, assignedPayload);

    // Store active booking reference
    void notifyPatientServiceUpdate(updatedBooking.patientId, 'Ambulance booking', bookingId, 'ACCEPTED');
    await redis.hset(REDIS_KEYS.STAFF_META(driverUserId), 'activeBookingId', bookingId);

    logger.info(`Ambulance Dispatch: Driver ${driverUserId} accepted booking ${bookingId}. Patient notified.`);

    return { success: true, message: 'Ambulance booking accepted successfully.' };
  } catch (err) {
    const message = (err as Error).message;
    logger.warn(`Ambulance dispatch accept failed for ${driverUserId} / ${bookingId}: ${message}`);
    return { success: false, message };
  }
}
