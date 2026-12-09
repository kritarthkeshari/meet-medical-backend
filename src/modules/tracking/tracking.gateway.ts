import { isTravellingToPatient, isFreshTrackingFix } from './tracking-policy';
import { Server as SocketServer, Socket } from 'socket.io';
import { onBookingStatus } from '../admin-notifications/admin-notifications.hooks';
import { providerChanged } from '../provider-map/provider-map.hub';
import { assertTakingNewWork } from '../providers/provider-status';
import { LIVE_TRACKING_STATUSES } from '../../utils/provider-booking-rules';
import { Role, BookingStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { eventEmitter } from '../../utils/emitter';
import {
  SOCKET_EVENTS,
  StaffLocationPayload,
  StaffGoOnlinePayload,
  StaffAcceptDispatchPayload,
  StaffBookingStatusPayload,
  PatientTrackBookingPayload,
  TrackingLocationEvent,
  TrackingStatusChangedEvent,
  TrackingStaffArrivedEvent,
} from './tracking.types';
import {
  cacheStaffLocation,
  getStaffLocation,
  markStaffOnline,
  markStaffOffline,
  calculateETA,
  getActiveTrackingBooking,
  getAnyBookingForTracking,
  startBatchFlush,
  stopBatchFlush,
} from './tracking.service';
import {
  dispatchBooking,
  dispatchAmbulance,
  handleStaffAcceptDispatch,
  handleDriverAcceptAmbulance,
  clearAllDispatchTimers,
} from './dispatch.service';
import { AuthenticatedSocketUser } from '../../middleware/socket.middleware';
import { calculateHaversineDistance } from '../../utils/pricing';
import { canWatch } from '../access-control/modules';

/**
 * Latest turn-by-turn navigation ETA per booking, as reported by the
 * provider's app. Used so status changes and a patient (re)joining the
 * tracking room show the navigation ETA instead of a straight-line estimate.
 */
const navEtaCache = new Map<string, { etaSeconds: number; distanceKm: number | null; at: number }>();
const NAV_ETA_MAX_AGE_MS = 60_000;

function isValidNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function navEtaToMinutes(seconds: number): number {
  // Round like the Google Navigation UI does, so both apps show the same minutes.
  return Math.max(1, Math.round(seconds / 60));
}

/** Fresh navigation ETA for a booking, aged by the time since it was reported. */
function getFreshNavEta(bookingId: string): { etaMinutes: number; etaSeconds: number; distanceKm: number | null } | null {
  const entry = navEtaCache.get(bookingId);
  if (!entry) return null;
  const elapsed = Date.now() - entry.at;
  if (elapsed > NAV_ETA_MAX_AGE_MS) {
    navEtaCache.delete(bookingId);
    return null;
  }
  const etaSeconds = Math.max(0, Math.round(entry.etaSeconds - elapsed / 1000));
  return { etaMinutes: navEtaToMinutes(etaSeconds), etaSeconds, distanceKm: entry.distanceKm };
}

/**
 * Initialize all real-time tracking socket event handlers.
 * Called once during server bootstrap after Socket.io is initialized.
 */
export function initializeTrackingGateway(io: SocketServer): void {
  // Start the Redis → Postgres batch flush loop
  startBatchFlush();

  // Register event emitter listener for appointment dispatch
  eventEmitter.on('booking_paid', async (booking: any) => {
    try {
      await dispatchBooking(booking);
    } catch (err) {
      logger.error(`Dispatch failed for booking ${booking.id}: ${(err as Error).message}`);
    }
  });

  // Register event emitter listener for ambulance dispatch (immediate — no payment gate)
  eventEmitter.on('ambulance_requested', async (booking: any) => {
    try {
      await dispatchAmbulance(booking);
    } catch (err) {
      logger.error(`Ambulance dispatch failed for booking ${booking.id}: ${(err as Error).message}`);
    }
  });

  // Handle new socket connections
  io.on('connection', (socket: Socket) => {
    const user = socket.data.user as AuthenticatedSocketUser;
    logger.info(`Socket connected: ${user.id} (${user.role}) [${socket.id}]`);

    // Auto-join user to their personal room for targeted messages
    if (user.role === Role.STAFF || (user.role as string) === 'DOCTOR') {
      socket.join(`staff_room_${user.id}`);
    } else if (user.role === Role.PATIENT) {
      socket.join(`patient_room_${user.id}`);
    } else if (canWatch(user, 'bookings')) {
      // Admins, and team members whose role includes Bookings.
      socket.join('admin_room');
    }

    // Staff Events

    socket.on(SOCKET_EVENTS.STAFF_GO_ONLINE, async (data: StaffGoOnlinePayload) => {
      if (user.role !== Role.STAFF) {
        socket.emit(SOCKET_EVENTS.ERROR, { message: 'Only staff can go online.' });
        return;
      }

      try {
        // Out of service means out of the dispatch pool, whatever the app asks.
        try {
          await assertTakingNewWork({ userId: user.id });
        } catch (err) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: (err as Error).message });
          return;
        }

        // Mark online in Redis
        await markStaffOnline(user.id);

        // Cache initial location
        await cacheStaffLocation(user.id, {
          lat: data.lat,
          lng: data.lng,
          heading: 0,
          speed: 0,
          accuracy: 0,
          timestamp: Date.now(),
        });

        // Update Postgres isOnline flag
        await prisma.staffProfile.update({
          where: { userId: user.id },
          data: { isOnline: true, latitude: data.lat, longitude: data.lng },
        });

        // Remember that availability was declared on *this* socket. Only such
        // a socket may retract it on disconnect — see the disconnect handler.
        socket.data.declaredOnline = true;

        logger.info(`Staff ${user.id} went online at [${data.lat}, ${data.lng}]`);
        socket.emit(SOCKET_EVENTS.STAFF_GO_ONLINE, { success: true });
      } catch (err) {
        logger.error(`Staff go_online failed: ${(err as Error).message}`);
        socket.emit(SOCKET_EVENTS.ERROR, { message: 'Failed to go online.' });
      }
    });

    socket.on(SOCKET_EVENTS.STAFF_GO_OFFLINE, async () => {
      if (user.role !== Role.STAFF) return;

      try {
        await markStaffOffline(user.id);
        await prisma.staffProfile.update({
          where: { userId: user.id },
          data: { isOnline: false },
        });

        socket.data.declaredOnline = false;

        logger.info(`Staff ${user.id} went offline.`);
        socket.emit(SOCKET_EVENTS.STAFF_GO_OFFLINE, { success: true });
      } catch (err) {
        logger.error(`Staff go_offline failed: ${(err as Error).message}`);
      }
    });

    socket.on(SOCKET_EVENTS.STAFF_LOCATION_UPDATE, async (data: StaffLocationPayload) => {
      if (user.role !== Role.STAFF) return;

      try {
        // 1. Cache in Redis (high-frequency, no DB write)
        await cacheStaffLocation(user.id, data);

        // 2. Resolve which booking this position belongs to.
        //
        // When the provider names the booking they are navigating to, that is
        // authoritative — the previous behaviour of always picking the most
        // recently updated active booking sent a provider holding two jobs to
        // the wrong patient's map. The lookup is still validated against the
        // sender, so a bookingId cannot be used to push a position into someone
        // else's tracking room.
        let activeBooking: any = null;

        if (data.bookingId) {
          const pinned = await getAnyBookingForTracking(data.bookingId);
          if (pinned) {
            const staffProfile = await prisma.staffProfile.findUnique({
              where: { userId: user.id },
              select: { id: true },
            });
            if (staffProfile && pinned.staffId === staffProfile.id) {
              activeBooking = pinned;
            } else {
              logger.warn(
                `Staff ${user.id} sent a location for booking ${data.bookingId} that is not theirs — ignoring the pin.`
              );
            }
          }
        }

        if (!activeBooking) {
          activeBooking = await getActiveTrackingBooking(user.id);
        }

        if (activeBooking && isTravellingToPatient(String(activeBooking.status))) {
          // Calculate ETA to patient's location
          let etaMinutes = calculateETA(
            data.lat,
            data.lng,
            activeBooking.startLocationLat,
            activeBooking.startLocationLng,
            data.speed
          );

          // Distance is what the patient's screen shows alongside the ETA; it
          // was previously computed on the device from a stale destination.
          let distanceKm =
            activeBooking.startLocationLat && activeBooking.startLocationLng
              ? Number(
                  calculateHaversineDistance(
                    data.lat,
                    data.lng,
                    activeBooking.startLocationLat,
                    activeBooking.startLocationLng
                  ).toFixed(3)
                )
              : null;

          // While the provider runs turn-by-turn navigation, its route ETA is
          // the number they see — use it so the patient sees the same one.
          let etaSource: 'navigation' | 'estimate' = 'estimate';
          let navEtaSeconds: number | null = null;
          if (isValidNumber(data.etaSeconds)) {
            navEtaSeconds = Math.round(data.etaSeconds);
            etaMinutes = navEtaToMinutes(navEtaSeconds);
            etaSource = 'navigation';
            if (isValidNumber(data.remainingDistanceMeters)) {
              distanceKm = Number((data.remainingDistanceMeters / 1000).toFixed(3));
            }
            navEtaCache.set(activeBooking.id, {
              etaSeconds: navEtaSeconds,
              distanceKm,
              at: Date.now(),
            });
          } else if (!data.navActive) {
            navEtaCache.delete(activeBooking.id);
          }

          // Broadcast live location to patient tracking room
          const trackingPayload: TrackingLocationEvent = {
            lat: data.lat,
            lng: data.lng,
            heading: data.heading,
            speed: data.speed,
            etaMinutes,
            distanceKm,
            bookingId: activeBooking.id,
            etaSeconds: navEtaSeconds,
            etaSource,
            navActive: !!data.navActive,
            updatedAt: new Date().toISOString(),
          };

          logger.info(`Broadcasting tracking:location to room booking:${activeBooking.id} with coords lat:${data.lat}, lng:${data.lng}`);
          io.to(`booking:${activeBooking.id}`).emit(SOCKET_EVENTS.TRACKING_LOCATION, trackingPayload);
          io.to(`patient_room_${activeBooking.patient.user.id}`).emit(SOCKET_EVENTS.TRACKING_LOCATION, trackingPayload);

          // Update current location on the booking record (via Redis, flushed in batch)
          // We also do a lightweight inline update for the booking's current coords if supported
          if (activeBooking.bookingType === 'SERVICE') {
            await prisma.serviceBooking.update({
              where: { id: activeBooking.id },
              data: {
                currentLocationLat: data.lat,
                currentLocationLng: data.lng,
              },
            });
          }

          // Arrival is announced when the provider marks it, not from
          // proximity — see the ARRIVED branch of staff:booking_status_change.
          //
          // This used to fire on *every* GPS fix while the provider was within
          // 100m and still ON_THE_WAY, so the patient got "<name> has arrived"
          // over and over for as long as they stood near the door, and many
          // times a second during a simulation.
        }
      } catch (err) {
        logger.error(`Location update failed for ${user.id}: ${(err as Error).message}`);
      }
    });

    socket.on(SOCKET_EVENTS.STAFF_ACCEPT_DISPATCH, async (data: StaffAcceptDispatchPayload) => {
      if (user.role !== Role.STAFF) {
        socket.emit(SOCKET_EVENTS.ERROR, { message: 'Only staff can accept dispatches.' });
        return;
      }

      const result = await handleStaffAcceptDispatch(user.id, data.bookingId);

      if (result.success) {
        // Join staff into the booking tracking room
        socket.join(`booking:${data.bookingId}`);
        socket.emit(SOCKET_EVENTS.STAFF_ACCEPT_DISPATCH, { success: true, message: result.message });
      } else {
        socket.emit(SOCKET_EVENTS.ERROR, { message: result.message });
      }
    });

    // Ambulance driver accepts dispatch
    socket.on(SOCKET_EVENTS.AMBULANCE_ACCEPT, async (data: StaffAcceptDispatchPayload) => {
      if (user.role !== Role.STAFF) {
        socket.emit(SOCKET_EVENTS.ERROR, { message: 'Only ambulance drivers can accept ambulance dispatches.' });
        return;
      }

      const result = await handleDriverAcceptAmbulance(user.id, data.bookingId);

      if (result.success) {
        socket.join(`booking:${data.bookingId}`);
        socket.emit(SOCKET_EVENTS.AMBULANCE_ACCEPT, { success: true, message: result.message });
      } else {
        socket.emit(SOCKET_EVENTS.ERROR, { message: result.message });
      }
    });

    socket.on(SOCKET_EVENTS.STAFF_BOOKING_STATUS, async (data: StaffBookingStatusPayload) => {
      if (user.role !== Role.STAFF) return;

      try {
        const staffProfile = await prisma.staffProfile.findUnique({
          where: { userId: user.id },
          include: { user: { select: { name: true } } },
        });

        if (!staffProfile) return;

        const booking = await getAnyBookingForTracking(data.bookingId);

        if (!booking || booking.staffId !== staffProfile.id) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: 'Booking not assigned to you.' });
          return;
        }

        if (['COMPLETED', 'CANCELLED', 'EXPIRED'].includes(String(booking.status))) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: 'This booking has already ended.' });
          return;
        }

        // Completing and cancelling have their own endpoints, which pay the
        // provider, check the patient's OTP and refuse a cancellation after
        // accepting. This connection only reports travel.
        if (!LIVE_TRACKING_STATUSES.has(String(data.status))) {
          socket.emit(SOCKET_EVENTS.ERROR, {
            message: 'Use the booking screen to complete or cancel a visit.',
          });
          return;
        }

        // Calculate ETA for the status update
        const staffLoc = await getStaffLocation(user.id);
        let etaMinutes: number | null = null;
        const statusNavEta = isTravellingToPatient(String(data.status))
          ? getFreshNavEta(data.bookingId)
          : null;
        if (statusNavEta) {
          // The provider's turn-by-turn navigation ETA wins over the estimate.
          etaMinutes = statusNavEta.etaMinutes;
        } else if (staffLoc && isTravellingToPatient(String(data.status))) {
          etaMinutes = calculateETA(
            staffLoc.lat,
            staffLoc.lng,
            booking.startLocationLat,
            booking.startLocationLng,
            parseFloat(staffLoc.meta.speed) || undefined
          );
        }

        // Persist status change to database so getActiveTrackingBooking will pick it up
        try {
          if ((data.status as string) !== 'ARRIVED') {
            if (booking.bookingType === 'DOCTOR') {
              await prisma.doctorBooking.update({ where: { id: booking.id }, data: { status: data.status as BookingStatus } });
            } else if (booking.bookingType === 'SERVICE') {
              await prisma.serviceBooking.update({ where: { id: booking.id }, data: { status: data.status as BookingStatus } });
            } else if (booking.bookingType === 'NURSING') {
              await prisma.nursingRequest.update({ where: { id: booking.id }, data: { status: data.status as any } });
            }
          }
        } catch (dbErr) {
          logger.warn(`Failed to update booking status in DB via socket: ${(dbErr as Error).message}`);
        }

        // Broadcast status change to the booking tracking room
        const statusPayload: TrackingStatusChangedEvent = {
          bookingId: data.bookingId,
          status: data.status,
          staffName: staffProfile.user.name,
          etaMinutes,
        };

        io.to(`booking:${data.bookingId}`).emit(SOCKET_EVENTS.TRACKING_STATUS_CHANGED, statusPayload);

        // This path writes ON_THE_WAY directly and only broadcasts ARRIVED, so
        // neither passes through syncBookingStatus. Reported here instead; the
        // notifier de-duplicates if the sync reports the same change as well.
        onBookingStatus(data.bookingId, data.status as string);
        providerChanged(user.id);

        // The single, authoritative arrival announcement: the provider said so.
        if ((data.status as string) === 'ARRIVED') {
          const arrivedPayload: TrackingStaffArrivedEvent = {
            bookingId: data.bookingId,
            staffName: staffProfile.user.name ?? 'Healthcare Provider',
            arrivedAt: new Date().toISOString(),
          };
          io.to(`booking:${data.bookingId}`).emit(
            SOCKET_EVENTS.TRACKING_STAFF_ARRIVED,
            arrivedPayload
          );
          io.to(`patient_room_${booking.patient.user.id}`).emit(
            SOCKET_EVENTS.TRACKING_STAFF_ARRIVED,
            arrivedPayload
          );
        }

        // Also send to patient's personal room for notification
        const patientUserId = booking.patient.user.id;
        io.to(`patient_room_${patientUserId}`).emit(SOCKET_EVENTS.TRACKING_STATUS_CHANGED, statusPayload);

        // If ON_THE_WAY, ensure staff is in the booking room
        if (data.status === BookingStatus.ON_THE_WAY) {
          socket.join(`booking:${data.bookingId}`);
        }

        logger.info(`Booking ${data.bookingId} status → ${data.status} (via socket from ${user.id})`);
      } catch (err) {
        logger.error(`Booking status update failed: ${(err as Error).message}`);
        socket.emit(SOCKET_EVENTS.ERROR, { message: 'Failed to update booking status.' });
      }
    });

    // Patient Events 

    socket.on(SOCKET_EVENTS.PATIENT_TRACK_BOOKING, async (data: PatientTrackBookingPayload) => {
      if (user.role !== Role.PATIENT) {
        socket.emit(SOCKET_EVENTS.ERROR, { message: 'Only patients can track bookings.' });
        return;
      }

      try {
        // Validate patient owns this booking
        const patientProfile = await prisma.patientProfile.findUnique({
          where: { userId: user.id },
          select: { id: true },
        });

        if (!patientProfile) {
          logger.info(`PatientTrackBooking failed: No patientProfile found for userId ${user.id}`);
          socket.emit(SOCKET_EVENTS.ERROR, { message: 'Patient profile not found.' });
          return;
        }

        const booking = await getAnyBookingForTracking(data.bookingId);

        if (!booking) {
          logger.info(`PatientTrackBooking failed: Booking not found for id ${data.bookingId}`);
          socket.emit(SOCKET_EVENTS.ERROR, { message: 'Booking not found.' });
          return;
        }

        if (booking.patient.id !== patientProfile.id) {
          logger.info(`PatientTrackBooking failed: Patient ID mismatch. Booking patient ID: ${booking.patient.id}, User patient ID: ${patientProfile.id}`);
          socket.emit(SOCKET_EVENTS.ERROR, { message: 'Booking does not belong to you.' });
          return;
        }

        const trackableStatuses: string[] = [
          BookingStatus.PENDING,
          BookingStatus.ACCEPTED,
          BookingStatus.ON_THE_WAY,
          BookingStatus.IN_PROGRESS,
          'NURSE_ASSIGNED',
          'ARRIVED',
        ];

        if (!trackableStatuses.includes(booking.status as string)) {
          logger.info(`PatientTrackBooking failed: Invalid status ${booking.status} for booking ${data.bookingId}`);
          socket.emit(SOCKET_EVENTS.ERROR, { message: `Booking cannot be tracked in ${booking.status} status.` });
          return;
        }

        // Join the booking tracking room
        socket.join(`booking:${data.bookingId}`);
        logger.info(`Patient ${user.id} successfully joined tracking room for booking ${data.bookingId}`);

        // Send current staff location immediately if available
        if (booking.staff && isTravellingToPatient(String(booking.status))) {
          const staffLoc = await getStaffLocation(booking.staff.userId);
          if (staffLoc && isFreshTrackingFix(staffLoc.meta.lastUpdate)) {
            const nav = getFreshNavEta(data.bookingId);
            const etaMinutes = nav
              ? nav.etaMinutes
              : calculateETA(
                  staffLoc.lat,
                  staffLoc.lng,
                  booking.startLocationLat,
                  booking.startLocationLng,
                  parseFloat(staffLoc.meta.speed) || undefined
                );

            const currentLocation: TrackingLocationEvent = {
              lat: staffLoc.lat,
              lng: staffLoc.lng,
              heading: parseFloat(staffLoc.meta.heading) || 0,
              speed: parseFloat(staffLoc.meta.speed) || 0,
              etaMinutes,
              etaSeconds: nav?.etaSeconds ?? null,
              etaSource: nav ? 'navigation' : 'estimate',
              navActive: !!nav,
              distanceKm: nav?.distanceKm != null
                ? nav.distanceKm
                : booking.startLocationLat && booking.startLocationLng
                  ? Number(
                      calculateHaversineDistance(
                        staffLoc.lat,
                        staffLoc.lng,
                        booking.startLocationLat,
                        booking.startLocationLng
                      ).toFixed(3)
                    )
                  : null,
              bookingId: data.bookingId,
              updatedAt: new Date(parseInt(staffLoc.meta.lastUpdate)).toISOString(),
            };

            socket.emit(SOCKET_EVENTS.TRACKING_LOCATION, currentLocation);
          }
        }

        socket.emit(SOCKET_EVENTS.PATIENT_TRACK_BOOKING, { success: true, bookingId: data.bookingId });
      } catch (err) {
        logger.error(`Patient track booking failed: ${(err as Error).message}`);
        socket.emit(SOCKET_EVENTS.ERROR, { message: 'Failed to start tracking.' });
      }
    });

    socket.on(SOCKET_EVENTS.PATIENT_STOP_TRACKING, (data: PatientTrackBookingPayload) => {
      socket.leave(`booking:${data.bookingId}`);
      logger.debug(`Patient ${user.id} stopped tracking booking ${data.bookingId}`);
    });

    // Disconnect Handling 

    socket.on('disconnect', async (reason: string) => {
      logger.info(`Socket disconnected: ${user.id} (${user.role}) [${socket.id}] — ${reason}`);

      // A dropped socket means we lost live presence, so clear the Redis cache.
      //
      // The Postgres `isOnline` flag is deliberately left alone unless this
      // socket is the one that declared availability. It is the provider's own
      // availability switch, set from the app's toggle — and providers now hold
      // a socket for live location too, so clearing it here turned every
      // backgrounded app, tunnel change or brief signal loss into the provider
      // silently going unavailable.
      if (user.role === Role.STAFF) {
        try {
          await markStaffOffline(user.id);

          if (socket.data.declaredOnline === true) {
            await prisma.staffProfile.update({
              where: { userId: user.id },
              data: { isOnline: false },
            });
            logger.info(`Staff ${user.id} auto-offline on disconnect.`);
          } else {
            logger.info(
              `Staff ${user.id} socket dropped; presence cleared, availability left as set.`
            );
          }
        } catch (err) {
          logger.error(`Failed to clear presence for staff ${user.id} on disconnect: ${(err as Error).message}`);
        }
      }
    });
  });

  logger.info('Tracking gateway initialized — listening for real-time socket events.');
}

/**
 * Cleanup function for graceful shutdown.
 */
export async function shutdownTrackingGateway(): Promise<void> {
  clearAllDispatchTimers();
  await stopBatchFlush();
  logger.info('Tracking gateway shut down cleanly.');
}
