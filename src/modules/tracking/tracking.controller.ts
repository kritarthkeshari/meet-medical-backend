import { isTravellingToPatient } from './tracking-policy';
import { Request, Response, NextFunction } from 'express';
import { getIO } from '../../config/socket';
import { Role, BookingStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import {
  SOCKET_EVENTS,
  TrackingLocationEvent,
} from './tracking.types';
import {
  cacheStaffLocation,
  calculateETA,
  getActiveTrackingBooking,
  getAnyBookingForTracking,
} from './tracking.service';
import { calculateHaversineDistance } from '../../utils/pricing';

export class TrackingController {
  static async updateLiveLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      if (user.role !== Role.STAFF) {
        res.status(403).json({ status: 'error', message: 'Only staff can post live locations.' });
        return;
      }

      const { lat, lng, heading = 0, speed = 0, accuracy = 0, bookingId } = req.body;

      const data = {
        lat,
        lng,
        heading,
        speed,
        accuracy,
        timestamp: Date.now(),
      };

      // 1. Cache in Redis (high-frequency, no DB write)
      await cacheStaffLocation(user.id, data);

      // 2. Resolve the booking this position belongs to. A bookingId named by
      // the provider wins, but only after it is confirmed to be theirs — see the
      // matching check in tracking.gateway.ts.
      let activeBooking: any = null;

      if (bookingId) {
        const pinned = await getAnyBookingForTracking(String(bookingId));
        if (pinned) {
          const staffProfile = await prisma.staffProfile.findUnique({
            where: { userId: user.id },
            select: { id: true },
          });
          if (staffProfile && pinned.staffId === staffProfile.id) {
            activeBooking = pinned;
          }
        }
      }

      if (!activeBooking) {
        activeBooking = await getActiveTrackingBooking(user.id);
      }

      const io = getIO();

      if (activeBooking && isTravellingToPatient(String(activeBooking.status))) {
        // Calculate ETA to patient's location
        const etaMinutes = calculateETA(
          data.lat,
          data.lng,
          activeBooking.startLocationLat,
          activeBooking.startLocationLng,
          data.speed
        );

        // Broadcast live location to patient tracking room
        const trackingPayload: TrackingLocationEvent = {
          lat: data.lat,
          lng: data.lng,
          heading: data.heading,
          speed: data.speed,
          etaMinutes,
          distanceKm:
            activeBooking.startLocationLat && activeBooking.startLocationLng
              ? Number(
                  calculateHaversineDistance(
                    data.lat,
                    data.lng,
                    activeBooking.startLocationLat,
                    activeBooking.startLocationLng
                  ).toFixed(3)
                )
              : null,
          bookingId: activeBooking.id,
          updatedAt: new Date().toISOString(),
        };

        io.to(`booking:${activeBooking.id}`).emit(SOCKET_EVENTS.TRACKING_LOCATION, trackingPayload);
        // The patient's personal room is the fallback for a client that has not
        // (yet) joined the booking room — the socket path already does this, and
        // without it the REST fallback silently reached nobody on a reconnect.
        if (activeBooking.patient?.user?.id) {
          io.to(`patient_room_${activeBooking.patient.user.id}`).emit(
            SOCKET_EVENTS.TRACKING_LOCATION,
            trackingPayload
          );
        }

        // Update current location on the booking record (via Redis, flushed in batch)
        if (activeBooking.bookingType === 'SERVICE') {
          await prisma.serviceBooking.update({
            where: { id: activeBooking.id },
            data: {
              currentLocationLat: data.lat,
              currentLocationLng: data.lng,
            },
          });
        }

        // Arrival is announced from the provider's explicit status change
        // (see tracking.gateway.ts), not from proximity on every fix — that
        // repeated the "has arrived" alert for as long as they stood nearby.
      }

      res.status(200).json({ status: 'success', message: 'Location updated successfully' });
    } catch (error) {
      next(error);
    }
  }
}
