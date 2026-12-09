/**
 * Per-domain enforcement flags for the location serviceability gate.
 *
 * ServiceBooking and NursingRequest already carry coordinates, so they are gated
 * from day one. The other four domains (doctor home visit, lab, pharmacy,
 * equipment) only gained addressLat/addressLng in this change and their clients
 * do not send them yet — enabling those before the apps ship would reject every
 * booking. Until then `assertServiceable` logs the rejection it *would* have made
 * instead of throwing, which gives a dry-run signal in logs/ to confirm coverage
 * data is sane before flipping the switch.
 *
 * Override at runtime with a comma-separated env var, e.g.
 *   GEO_ENFORCED_DOMAINS=SERVICE_BOOKING,NURSING_REQUEST,LAB_BOOKING
 * An empty value disables the gate entirely (useful for staging).
 */

export type GeoDomain =
  | 'SERVICE_BOOKING'
  | 'NURSING_REQUEST'
  | 'DOCTOR_BOOKING'
  | 'LAB_BOOKING'
  | 'PHARMACY_ORDER'
  | 'EQUIPMENT_RENTAL';

const DEFAULTS: Record<GeoDomain, boolean> = {
  SERVICE_BOOKING: true,
  NURSING_REQUEST: true,
  DOCTOR_BOOKING: false,
  LAB_BOOKING: false,
  PHARMACY_ORDER: false,
  EQUIPMENT_RENTAL: false,
};

function resolve(): Record<GeoDomain, boolean> {
  const raw = process.env.GEO_ENFORCED_DOMAINS;
  if (raw === undefined) return DEFAULTS;

  const enabled = new Set(
    raw
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
  );

  return (Object.keys(DEFAULTS) as GeoDomain[]).reduce((acc, domain) => {
    acc[domain] = enabled.has(domain);
    return acc;
  }, {} as Record<GeoDomain, boolean>);
}

export const GEO_ENFORCED_DOMAINS = resolve();

export function isDomainEnforced(domain: GeoDomain): boolean {
  return GEO_ENFORCED_DOMAINS[domain] === true;
}

/**
 * Coarse prefilter for dispatch. Staff are matched against their own
 * serviceRadiusKm, but the Redis GEORADIUS query needs some ceiling — this is it.
 * It must be >= the largest radius any staff member could be given.
 */
export const MAX_DISPATCH_RADIUS_KM = 50;

/** Bounds accepted for any radius value, admin or staff. */
export const MIN_RADIUS_KM = 1;
export const MAX_RADIUS_KM = 100;
