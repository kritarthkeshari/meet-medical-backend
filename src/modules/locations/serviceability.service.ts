import prisma from '../../utils/prisma';
import redis, { isRedisReady } from '../../utils/redis';
import logger from '../../utils/logger';
import { BadRequestError } from '../../utils/errors';
import { calculateHaversineDistance } from '../../utils/pricing';
import { GeoDomain, isDomainEnforced } from './serviceability.config';

const CACHE_KEY = 'locations:active';
const CACHE_TTL_SECONDS = 300;

export interface CoverageMatch {
  locationId: string;
  name: string;
  city: string;
  distanceKm: number;
  radiusKm: number;
}

export interface ServiceabilityResult {
  serviceable: boolean;
  matchedLocations: CoverageMatch[];
  /** Distance to the closest location centre, whether or not it covers the point. */
  nearestKm: number | null;
  nearestLocation: { id: string; name: string; city: string } | null;
  /**
   * Locations covering this point regardless of the service filter.
   *
   * Non-empty while `serviceable` is false means the address *is* inside a
   * serviced area and the chosen service simply is not linked to it — a very
   * different problem from "we don't operate here", and the two used to be
   * reported with the same message.
   */
  coveringLocations: CoverageMatch[];
}

type ActiveLocation = {
  id: string;
  name: string;
  city: string;
  centerLat: number;
  centerLng: number;
  radiusKm: number;
};

export class ServiceabilityService {
  /**
   * Active locations, cached in Redis. Read on every booking creation and every
   * dispatch fan-out, so it must not hit Postgres each time. Falls through to the
   * database whenever Redis is unavailable — a cache outage must not make the
   * whole platform look unserviceable.
   */
  static async getActiveLocations(): Promise<ActiveLocation[]> {
    // Skip Redis entirely when it is not connected. Waiting for the command to
    // time out would add the full `commandTimeout` to *every* serviceability
    // check — twice, once for the read and once for the write-back — which is
    // enough to push a booking request past the client's own timeout.
    if (isRedisReady()) {
      try {
        const cached = await redis.get(CACHE_KEY);
        if (cached) return JSON.parse(cached) as ActiveLocation[];
      } catch (e: any) {
        logger.warn(`Serviceability cache read failed, falling back to DB: ${e?.message || e}`);
      }
    }

    const locations = await prisma.location.findMany({
      where: { isActive: true },
      select: { id: true, name: true, city: true, centerLat: true, centerLng: true, radiusKm: true },
    });

    if (isRedisReady()) {
      try {
        await redis.set(CACHE_KEY, JSON.stringify(locations), 'EX', CACHE_TTL_SECONDS);
      } catch {
        // Non-fatal: we already have the data.
      }
    }

    return locations;
  }

  /** Call after any admin write to Location or ServiceLocation. */
  static async invalidateCache(): Promise<void> {
    if (!isRedisReady()) return;
    try {
      await redis.del(CACHE_KEY);
    } catch (e: any) {
      logger.warn(`Serviceability cache invalidation failed: ${e?.message || e}`);
    }
  }

  /** Distance from a point to every active location, nearest first. */
  private static measure(
    lat: number,
    lng: number,
    locations: ActiveLocation[]
  ): CoverageMatch[] {
    return locations
      .map((l) => ({
        locationId: l.id,
        name: l.name,
        city: l.city,
        radiusKm: l.radiusKm,
        distanceKm: calculateHaversineDistance(lat, lng, l.centerLat, l.centerLng),
      }))
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }

  /** Active locations whose circle contains the point, nearest first. */
  static async resolveCoverage(lat: number, lng: number): Promise<CoverageMatch[]> {
    const locations = await this.getActiveLocations();
    return this.measure(lat, lng, locations).filter((m) => m.distanceKm <= m.radiusKm);
  }

  /**
   * Is this point serviceable?
   *
   * With a nursingServiceId, only that service's own location links count, and
   * each link's radiusKm overrides the location default when set. A service with
   * no active links is serviceable nowhere — that is deliberate, so a newly
   * created service is not silently sold everywhere before ops assigns it.
   *
   * Without one, the point only has to fall inside any active location.
   */
  static async check(
    lat: number,
    lng: number,
    opts: { nursingServiceId?: string } = {}
  ): Promise<ServiceabilityResult> {
    // Resolve the active-location list once and derive everything from it. This
    // used to be fetched twice (coverage + nearest); with Redis unreachable each
    // fetch cost a full command timeout plus a DB fallback, which pushed the
    // whole request past the app's 10s timeout.
    const locations = await this.getActiveLocations();
    const distances = this.measure(lat, lng, locations);

    const generalCoverage = distances.filter((m) => m.distanceKm <= m.radiusKm);
    const matches = opts.nursingServiceId
      ? await this.resolveServiceCoverage(lat, lng, opts.nursingServiceId)
      : generalCoverage;

    const nearest = distances.length > 0 ? distances[0] : null;

    return {
      serviceable: matches.length > 0,
      matchedLocations: matches,
      nearestKm: nearest ? nearest.distanceKm : null,
      nearestLocation: nearest
        ? { id: nearest.locationId, name: nearest.name, city: nearest.city }
        : null,
      coveringLocations: generalCoverage,
    };
  }

  /** Coverage restricted to the locations one service is published in. */
  static async resolveServiceCoverage(
    lat: number,
    lng: number,
    nursingServiceId: string
  ): Promise<CoverageMatch[]> {
    const links = await prisma.serviceLocation.findMany({
      where: { nursingServiceId, isActive: true, location: { isActive: true } },
      include: {
        location: {
          select: { id: true, name: true, city: true, centerLat: true, centerLng: true, radiusKm: true },
        },
      },
    });

    return links
      .map((link) => {
        const effectiveRadiusKm = link.radiusKm ?? link.location.radiusKm;
        return {
          locationId: link.location.id,
          name: link.location.name,
          city: link.location.city,
          radiusKm: effectiveRadiusKm,
          distanceKm: calculateHaversineDistance(
            lat,
            lng,
            link.location.centerLat,
            link.location.centerLng
          ),
        };
      })
      .filter((m) => m.distanceKm <= m.radiusKm)
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }

  /** Closest location centre regardless of radius — used for the error message. */
  private static async findNearest(lat: number, lng: number): Promise<CoverageMatch | null> {
    const locations = await this.getActiveLocations();
    if (locations.length === 0) return null;
    return this.measure(lat, lng, locations)[0];
  }

  /**
   * The booking gate. Throws BadRequestError when the address falls outside every
   * serviced area — unless the domain is not yet enforced, in which case it logs
   * the would-be rejection and returns.
   */
  static async assertServiceable(
    domain: GeoDomain,
    lat: number | null | undefined,
    lng: number | null | undefined,
    opts: { nursingServiceId?: string; label?: string } = {}
  ): Promise<void> {
    const enforced = isDomainEnforced(domain);
    const hasCoords = Number.isFinite(lat as number) && Number.isFinite(lng as number);

    if (!hasCoords) {
      if (enforced) {
        throw new BadRequestError(
          'A precise delivery location is required. Please pick your address on the map and try again.'
        );
      }
      logger.warn(`[geo-gate:${domain}] dry-run: booking created without coordinates`);
      return;
    }

    const result = await this.check(lat as number, lng as number, opts);
    if (result.serviceable) return;

    const message = this.buildRejectionMessage(result);

    if (!enforced) {
      logger.warn(
        `[geo-gate:${domain}] dry-run: would have rejected ${lat},${lng}` +
          `${opts.label ? ` (${opts.label})` : ''} — ${message}`
      );
      return;
    }

    const reason = result.coveringLocations.length > 0
      ? `service-not-linked (covered by ${result.coveringLocations.map((c) => c.name).join(', ')})`
      : 'outside-all-coverage';
    logger.info(`[geo-gate:${domain}] rejected booking at ${lat},${lng} [${reason}] — ${message}`);
    throw new BadRequestError(message);
  }

  private static buildRejectionMessage(result: ServiceabilityResult): string {
    if (result.nearestKm === null) {
      return 'We are not serving any areas yet. Please try again later.';
    }

    // The address is inside a serviced area — the service just is not offered
    // there. Reporting "we don't serve this address" here sent people looking
    // at coordinates and radii when the fix is to link the service to the
    // location in admin.
    if (result.coveringLocations.length > 0) {
      const area = result.coveringLocations[0].name;
      return (
        `This service is not available in ${area} yet. ` +
        `We cover this address for other services — please try a different one, ` +
        `or contact support.`
      );
    }

    const nearestName = result.nearestLocation?.name || 'our nearest serviced area';
    return (
      `We do not currently serve this address. The nearest area we cover is ` +
      `${nearestName}, about ${result.nearestKm.toFixed(1)} km away.`
    );
  }
}

export default ServiceabilityService;
