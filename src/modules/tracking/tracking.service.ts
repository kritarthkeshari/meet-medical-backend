import redis, { isRedisReady } from '../../utils/redis';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { calculateHaversineDistance } from '../../utils/pricing';
import {
  REDIS_KEYS,
  CachedStaffMeta,
  NearbyStaffResult,
  StaffLocationPayload,
} from './tracking.types';
import { providerChanged, recordProviderFix } from '../provider-map/provider-map.hub';
import { BookingStatus, AmbulanceStatus, ConsultationType } from '@prisma/client';

// Batch flush interval (30 seconds)
const FLUSH_INTERVAL_MS = 30_000;

// Set of staff IDs whose locations changed since last flush
const dirtyStaffIds = new Set<string>();

// Interval handle for cleanup on shutdown
let flushIntervalHandle: ReturnType<typeof setInterval> | null = null;

/**
 * Runs a Redis presence write without ever throwing at the caller.
 *
 * Presence and geo data are a *cache* — the source of truth is
 * `StaffProfile.isOnline` / `latitude` / `longitude` in Postgres, which the
 * caller has already committed by the time we get here. Letting an ioredis
 * failure ("Command timed out", "Stream isn't writeable") propagate turned a
 * healthy availability toggle into a 400 for the partner, so these writes are
 * retried briefly and then downgraded to a logged warning.
 *
 * Returns true when the cache was updated, false when it was not — callers that
 * care (dispatch visibility) can surface it; nobody has to handle an exception.
 */
async function presenceWrite(label: string, run: () => Promise<void>): Promise<boolean> {
  if (!isRedisReady()) {
    logger.warn(`Redis unavailable, skipping ${label}. Staff presence cache is stale.`);
    return false;
  }

  const attempts = 2;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await run();
      return true;
    } catch (err: any) {
      const message = err?.message || String(err);
      if (attempt === attempts) {
        logger.error(
          `Redis presence write failed after ${attempts} attempts — ${label}: ${message}. ` +
            `The database state is correct, but proximity dispatch will not see this staff member until Redis recovers.`
        );
        return false;
      }
      logger.warn(`Redis presence write attempt ${attempt} failed — ${label}: ${message}. Retrying.`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  return false;
}

/**
 * Cache a staff member's GPS coordinates in Redis using GEOADD + metadata hash.
 */
export async function cacheStaffLocation(
  userId: string,
  payload: StaffLocationPayload
): Promise<boolean> {
  // The admin live map, independent of Redis.
  recordProviderFix(userId, payload);
  return presenceWrite(`cacheStaffLocation(${userId})`, async () => {
    const pipeline = redis.pipeline();

    // GEOADD uses (longitude, latitude) order
    pipeline.geoadd(REDIS_KEYS.STAFF_GEO, payload.lng, payload.lat, userId);

    // Store metadata as hash
    pipeline.hset(REDIS_KEYS.STAFF_META(userId), {
      heading: String(payload.heading),
      speed: String(payload.speed),
      accuracy: String(payload.accuracy),
      lastUpdate: String(payload.timestamp),
      lat: String(payload.lat),
      lng: String(payload.lng),
    });

    await pipeline.exec();

    // Mark as dirty for next batch flush
    dirtyStaffIds.add(userId);
  });
}

/**
 * Get a staff member's cached location from Redis.
 * Returns null if not found (staff offline or never cached).
 */
export async function getStaffLocation(
  userId: string
): Promise<{ lat: number; lng: number; meta: CachedStaffMeta } | null> {
  const [geoPos, meta] = await Promise.all([
    redis.geopos(REDIS_KEYS.STAFF_GEO, userId),
    redis.hgetall(REDIS_KEYS.STAFF_META(userId)),
  ]);

  if (!geoPos || !geoPos[0] || !meta || Object.keys(meta).length === 0) {
    return null;
  }

  return {
    lng: parseFloat(geoPos[0][0]),
    lat: parseFloat(geoPos[0][1]),
    meta: meta as unknown as CachedStaffMeta,
  };
}

/**
 * Find nearby online staff using Redis GEORADIUS.
 * Returns staff sorted by distance (nearest first).
 */
export async function findNearbyStaff(
  lat: number,
  lng: number,
  radiusKm: number,
  staffType?: string
): Promise<NearbyStaffResult[]> {
  // GEORADIUS returns [member, distance, [lng, lat]] with WITHCOORD + WITHDIST + ASC
  const results = await redis.georadius(
    REDIS_KEYS.STAFF_GEO,
    lng,
    lat,
    radiusKm,
    'km',
    'WITHCOORD',
    'WITHDIST',
    'ASC',
    'COUNT',
    100
  );

  if (!results || results.length === 0) {
    return [];
  }

  // Parse GEORADIUS response: each entry is [userId, distance, [lng, lat]]
  const parsed: NearbyStaffResult[] = [];

  for (const rawEntry of results) {
    // ioredis returns loosely typed arrays — cast for safe indexing
    const entry = rawEntry as any[];
    // entry format: [userId, distanceStr, [lngStr, latStr]]
    const userId = entry[0] as string;
    const distanceKm = parseFloat(entry[1] as string);
    const coords = entry[2] as string[];
    const staffLng = parseFloat(coords[0]);
    const staffLat = parseFloat(coords[1]);

    // Check if staff is in the online set
    const isOnline = await redis.sismember(REDIS_KEYS.STAFF_ONLINE, userId);
    if (!isOnline) continue;

    parsed.push({
      userId,
      distanceKm,
      lat: staffLat,
      lng: staffLng,
    });
  }

  if (parsed.length === 0) return [];

  // The GEORADIUS above is only a coarse prefilter bounded by MAX_DISPATCH_RADIUS_KM.
  // The real test is per-staff: a booking reaches someone only when it falls inside
  // *their* admin-governed serviceRadiusKm. Always hit the DB, since that column
  // is not mirrored into Redis.
  const staffProfiles = await prisma.staffProfile.findMany({
    where: {
      userId: { in: parsed.map((s) => s.userId) },
      verificationStatus: 'APPROVED',
      // Unpublished, suspended and deactivated providers get no new work, even
      // if a stale presence entry still says they are online.
      isPublished: true,
      user: { status: { in: ['ACTIVE', 'PENDING'] } },
      ...(staffType ? { staffType: staffType as any } : {}),
    },
    select: { userId: true, serviceRadiusKm: true },
  });

  const reachByUserId = new Map(staffProfiles.map((s) => [s.userId, s.serviceRadiusKm]));

  return parsed.filter((s) => {
    const reachKm = reachByUserId.get(s.userId);
    return reachKm !== undefined && s.distanceKm <= reachKm;
  });
}

/**
 * Mark a staff member as online in Redis.
 */
export async function markStaffOnline(userId: string): Promise<boolean> {
  providerChanged(userId);
  return presenceWrite(`markStaffOnline(${userId})`, async () => {
    await redis.sadd(REDIS_KEYS.STAFF_ONLINE, userId);
  });
}

/**
 * Mark a staff member as offline in Redis and clean up geo data.
 */
export async function markStaffOffline(userId: string): Promise<boolean> {
  providerChanged(userId);
  return presenceWrite(`markStaffOffline(${userId})`, async () => {
    const pipeline = redis.pipeline();
    pipeline.srem(REDIS_KEYS.STAFF_ONLINE, userId);
    pipeline.zrem(REDIS_KEYS.STAFF_GEO, userId);
    pipeline.del(REDIS_KEYS.STAFF_META(userId));
    await pipeline.exec();
  });
}

/**
 * Calculate ETA in minutes based on Haversine distance and reported speed.
 * Falls back to 30 km/h if no speed data available.
 */
export function calculateETA(
  staffLat: number,
  staffLng: number,
  patientLat: number,
  patientLng: number,
  reportedSpeedKmh?: number
): number {
  const distanceKm = calculateHaversineDistance(staffLat, staffLng, patientLat, patientLng);
  const speedKmh = reportedSpeedKmh && reportedSpeedKmh > 2 ? reportedSpeedKmh : 30;
  const etaMinutes = (distanceKm / speedKmh) * 60;
  return Math.max(1, Math.round(etaMinutes)); // Minimum 1 minute
}

/**
 * Check if staff has arrived within proximity threshold of the patient location.
 */
export function hasStaffArrived(
  staffLat: number,
  staffLng: number,
  patientLat: number,
  patientLng: number,
  thresholdKm: number = 0.1 // 100 meters
): boolean {
  const distance = calculateHaversineDistance(staffLat, staffLng, patientLat, patientLng);
  return distance <= thresholdKm;
}

/**
 * Get the active booking (ACCEPTED / ON_THE_WAY / IN_PROGRESS) for a staff member.
 * Returns the booking that should receive live GPS tracking data.
 */
export async function getActiveTrackingBooking(staffUserId: string) {
  const staffProfile = await prisma.staffProfile.findUnique({
    where: { userId: staffUserId },
    select: { id: true, staffType: true },
  });

  if (!staffProfile) return null;
  
  const allActive: any[] = [];

  const activeServiceBooking = await prisma.serviceBooking.findFirst({
    where: {
      staffId: staffProfile.id,
      status: {
        in: [BookingStatus.ON_THE_WAY],
      },
    },
    include: {
      patient: {
        include: {
          user: { select: { id: true, name: true, phone: true } },
        },
      },
    },
    orderBy: { updatedAt: 'desc' },
  });

  if (activeServiceBooking) {
    allActive.push({
      id: activeServiceBooking.id,
      startLocationLat: activeServiceBooking.startLocationLat,
      startLocationLng: activeServiceBooking.startLocationLng,
      status: activeServiceBooking.status,
      staffId: activeServiceBooking.staffId,
      patient: activeServiceBooking.patient,
      bookingType: 'SERVICE',
      updatedAt: activeServiceBooking.updatedAt,
    });
  }

  // Fallback: check ambulance bookings for ambulance drivers
  const activeAmbulance = await prisma.ambulanceBooking.findFirst({
    where: {
      driverId: staffProfile.id,
      status: {
        in: [
          AmbulanceStatus.DRIVER_ASSIGNED,
          AmbulanceStatus.EN_ROUTE_TO_PICKUP,
          AmbulanceStatus.ARRIVED_AT_PICKUP,
          AmbulanceStatus.TRANSPORTING,
        ],
      },
    },
    include: {
      patient: {
        include: {
          user: { select: { id: true, name: true, phone: true } },
        },
      },
    },
    orderBy: { updatedAt: 'desc' },
  });

  if (activeAmbulance) {
    allActive.push({
      id: activeAmbulance.id,
      startLocationLat: activeAmbulance.pickupLat,
      startLocationLng: activeAmbulance.pickupLng,
      status: activeAmbulance.status as unknown as BookingStatus,
      staffId: activeAmbulance.driverId,
      patient: activeAmbulance.patient,
      bookingType: 'AMBULANCE',
      updatedAt: activeAmbulance.updatedAt,
    });
  }

  // Fallback: check DoctorBooking for HOME_VISIT
  const activeDoctorBooking = await prisma.doctorBooking.findFirst({
    where: {
      doctor: { staffProfileId: staffProfile.id },
      consultationType: ConsultationType.HOME_VISIT,
      status: {
        in: [BookingStatus.ON_THE_WAY],
      },
    },
    include: {
      patient: {
        include: {
          user: { select: { id: true, name: true, phone: true } },
        },
      },
      doctor: true,
    },
    orderBy: { updatedAt: 'desc' },
  });

  if (activeDoctorBooking) {
    let lat = 0;
    let lng = 0;
    
    if (activeDoctorBooking.address) {
      try {
        const addr = JSON.parse(activeDoctorBooking.address);
        if (addr && addr.lat && addr.lng) {
          lat = parseFloat(addr.lat);
          lng = parseFloat(addr.lng);
        }
      } catch (e) {
        // Fallback or ignore
      }
    }

    allActive.push({
      id: activeDoctorBooking.id,
      startLocationLat: lat,
      startLocationLng: lng,
      status: activeDoctorBooking.status,
      staffId: staffProfile.id,
      patient: (activeDoctorBooking as any).patient,
      bookingType: 'DOCTOR',
      updatedAt: activeDoctorBooking.updatedAt,
    });
  }

  // Fallback: check NursingRequest
  const activeNursingRequest = await prisma.nursingRequest.findFirst({
    where: {
      nurseId: staffProfile.id,
      status: {
        // Share GPS only after the nurse actually starts travelling.
        in: ['ON_THE_WAY'] as any[],
      },
    },
    include: {
      patient: {
        include: {
          user: { select: { id: true, name: true, phone: true } },
        },
      },
    },
    orderBy: { updatedAt: 'desc' },
  });

  if (activeNursingRequest) {
    allActive.push({
      id: activeNursingRequest.id,
      startLocationLat: activeNursingRequest.startLocationLat,
      startLocationLng: activeNursingRequest.startLocationLng,
      status: activeNursingRequest.status as unknown as BookingStatus,
      staffId: staffProfile.id,
      patient: activeNursingRequest.patient,
      bookingType: 'NURSING',
      updatedAt: activeNursingRequest.updatedAt,
    });
  }

  if (allActive.length === 0) return null;

  // Return the booking that was most recently updated
  allActive.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  
  return allActive[0];
}

/**
 * Polymorphic fetcher to get any booking by ID for tracking purposes.
 * Normalizes the response so the gateway can blindly use it.
 */
export async function getAnyBookingForTracking(bookingId: string) {
  // 1. Try ServiceBooking
  const serviceBooking = await prisma.serviceBooking.findUnique({
    where: { id: bookingId },
    include: { patient: { include: { user: { select: { id: true } } } }, staff: { include: { user: { select: { name: true } } } } },
  });
  if (serviceBooking) {
    return {
      id: serviceBooking.id,
      startLocationLat: serviceBooking.startLocationLat,
      startLocationLng: serviceBooking.startLocationLng,
      status: serviceBooking.status,
      staffId: serviceBooking.staffId,
      patient: serviceBooking.patient,
      staff: serviceBooking.staff,
      bookingType: 'SERVICE'
    };
  }

  // 2. Try AmbulanceBooking
  const ambulanceBooking = await prisma.ambulanceBooking.findUnique({
    where: { id: bookingId },
    include: { patient: { include: { user: { select: { id: true } } } }, driver: { include: { user: { select: { name: true } } } } },
  });
  if (ambulanceBooking) {
    return {
      id: ambulanceBooking.id,
      startLocationLat: ambulanceBooking.pickupLat,
      startLocationLng: ambulanceBooking.pickupLng,
      status: ambulanceBooking.status as unknown as BookingStatus,
      staffId: ambulanceBooking.driverId,
      patient: ambulanceBooking.patient,
      staff: ambulanceBooking.driver,
      bookingType: 'AMBULANCE'
    };
  }

  // 3. Try DoctorBooking
  const doctorBooking = await prisma.doctorBooking.findUnique({
    where: { id: bookingId },
    include: { patient: { include: { user: { select: { id: true } } } }, doctor: { include: { staffProfile: { include: { user: { select: { name: true } } } } } } },
  });
  if (doctorBooking) {
    let lat = 0;
    let lng = 0;
    if (doctorBooking.address) {
      try {
        const addr = JSON.parse(doctorBooking.address);
        if (addr && addr.lat && addr.lng) {
          lat = parseFloat(addr.lat);
          lng = parseFloat(addr.lng);
        }
      } catch (e) {
        // ignore
      }
    }

    return {
      id: doctorBooking.id,
      startLocationLat: lat,
      startLocationLng: lng,
      status: doctorBooking.status,
      staffId: (doctorBooking as any).doctor?.staffProfileId || doctorBooking.doctorId,
      patient: (doctorBooking as any).patient,
      staff: (doctorBooking as any).doctor?.staffProfile,
      bookingType: 'DOCTOR'
    };
  }

  // 4. Try NursingRequest
  const nursingRequest = await prisma.nursingRequest.findUnique({
    where: { id: bookingId },
    include: { patient: { include: { user: { select: { id: true } } } }, nurse: { include: { user: { select: { name: true } } } } },
  });
  if (nursingRequest) {
    return {
      id: nursingRequest.id,
      startLocationLat: nursingRequest.startLocationLat || 0,
      startLocationLng: nursingRequest.startLocationLng || 0,
      status: nursingRequest.status as unknown as BookingStatus,
      staffId: nursingRequest.nurseId,
      patient: nursingRequest.patient,
      staff: nursingRequest.nurse,
      bookingType: 'NURSING'
    };
  }

  // 5. Try a care-plan visit: the provider travels to the member's address.
  const careVisit = await prisma.subscriptionVisit.findUnique({
    where: { id: bookingId },
    include: {
      member: { select: { lat: true, lng: true } },
      staff: { include: { user: { select: { name: true } } } },
      subscription: { select: { patient: { include: { user: { select: { id: true } } } } } },
    },
  });
  if (careVisit) {
    return {
      id: careVisit.id,
      startLocationLat: careVisit.member.lat ?? 0,
      startLocationLng: careVisit.member.lng ?? 0,
      status: careVisit.status as unknown as BookingStatus,
      staffId: careVisit.staffId,
      patient: careVisit.subscription.patient,
      staff: careVisit.staff,
      bookingType: 'CARE_VISIT'
    };
  }

  return null;
}

/**
 * Batch flush dirty staff locations from Redis → PostgreSQL.
 * Runs on a 30-second interval to avoid per-tick DB writes.
 */
async function batchFlushLocations(): Promise<void> {
  if (dirtyStaffIds.size === 0) return;

  const staffIds = Array.from(dirtyStaffIds);
  dirtyStaffIds.clear();

  logger.debug(`Flushing ${staffIds.length} dirty staff locations to PostgreSQL...`);

  try {
    let flushCount = 0;
    const chunkSize = 50;

    for (let i = 0; i < staffIds.length; i += chunkSize) {
      const chunk = staffIds.slice(i, i + chunkSize);
      const updates: Promise<any>[] = [];

      for (const userId of chunk) {
        const location = await getStaffLocation(userId);
        if (!location) continue;

        updates.push(
          prisma.staffProfile.updateMany({
            where: { userId },
            data: {
              latitude: location.lat,
              longitude: location.lng,
            },
          })
        );
      }

      await Promise.all(updates);
      flushCount += updates.length;
    }

    logger.debug(`Flushed ${flushCount} staff locations to PostgreSQL.`);
  } catch (err) {
    logger.error(`Batch flush failed: ${(err as Error).message}`);
    // Re-add failed IDs for next flush attempt
    staffIds.forEach((id) => dirtyStaffIds.add(id));
  }
}

/**
 * Start the periodic batch flush interval.
 */
export function startBatchFlush(): void {
  if (flushIntervalHandle) return;
  flushIntervalHandle = setInterval(batchFlushLocations, FLUSH_INTERVAL_MS);
  logger.info(`Location batch flush started (every ${FLUSH_INTERVAL_MS / 1000}s).`);
}

/**
 * Stop the periodic batch flush and do a final flush.
 */
export async function stopBatchFlush(): Promise<void> {
  if (flushIntervalHandle) {
    clearInterval(flushIntervalHandle);
    flushIntervalHandle = null;
  }
  // Final flush on shutdown
  await batchFlushLocations();
  logger.info('Location batch flush stopped (final flush completed).');
}
