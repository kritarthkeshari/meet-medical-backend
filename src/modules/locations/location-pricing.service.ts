import prisma from '../../utils/prisma';
import { calculateHaversineDistance } from '../../utils/pricing';

/**
 * What a home-care service costs where the patient actually is.
 *
 * A service is published into serviced areas (`ServiceLocation`), each with its
 * own radius around the area's centre. An area may state its own prices; where
 * it does not, the service's own prices stand. The same rule applies to care
 * packages through `CarePlanLocationPrice`.
 *
 * Everything here works from a point — the address the patient is booking for,
 * or the place they have switched the app to — so the price a patient is shown
 * and the price they are charged are decided the same way, in one place.
 */

export interface AreaPrices {
  locationId: string;
  locationName: string;
  city: string;
  distanceKm: number;
  radiusKm: number;
  basePrice: number | null;
  perDayPrice: number | null;
  strikeBasePrice: number | null;
  strikePerDayPrice: number | null;
  /** Package price by care plan id, for the plans this area prices itself. */
  planPrices: Record<string, { price: number; strikePrice: number | null; ratePerShift?: number | null; shiftRates?: Record<string, number> }>;
}

const num = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/// A strike-through price only means anything above the price being charged.
export const strikeOrNull = (strike: unknown, actual: unknown): number | null => {
  const s = num(strike);
  const a = num(actual);
  if (s === null) return null;
  if (a !== null && s <= a) return null;
  return s;
};

/**
 * The serviced area covering this point for this service, nearest centre first.
 *
 * Returns null when the point is outside every area the service is published
 * in — the caller decides whether that is "not serviceable here" or simply
 * "price it at the service's own rate".
 */
export async function resolveServiceArea(
  nursingServiceId: string,
  lat?: number | null,
  lng?: number | null,
): Promise<AreaPrices | null> {
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }

  const links = await prisma.serviceLocation.findMany({
    where: { nursingServiceId, isActive: true, location: { isActive: true } },
    include: { location: true },
  });
  if (links.length === 0) return null;

  let best: { link: (typeof links)[number]; distanceKm: number; radiusKm: number } | null = null;
  for (const link of links) {
    const radiusKm = link.radiusKm ?? link.location.radiusKm;
    const distanceKm = calculateHaversineDistance(lat, lng, link.location.centerLat, link.location.centerLng);
    if (distanceKm > radiusKm) continue;
    // Overlapping areas: the nearest centre is the one the address belongs to.
    if (!best || distanceKm < best.distanceKm) best = { link, distanceKm, radiusKm };
  }
  if (!best) return null;

  const planRows = await prisma.carePlanLocationPrice.findMany({
    where: { locationId: best.link.locationId, carePlan: { nursingServiceId } },
    select: { carePlanId: true, price: true, strikePrice: true, ratePerShift: true, shiftRates: true },
  });

  const planPrices: AreaPrices['planPrices'] = {};
  for (const row of planRows) {
    const price = num(row.price);
    if (price === null) continue;
    planPrices[row.carePlanId] = {
      price,
      strikePrice: strikeOrNull(row.strikePrice, price),
      ratePerShift: num(row.ratePerShift),
      shiftRates: readShiftRates(row.shiftRates),
    };
  }

  return {
    locationId: best.link.locationId,
    locationName: best.link.location.name,
    city: best.link.location.city,
    distanceKm: Math.round(best.distanceKm * 100) / 100,
    radiusKm: best.radiusKm,
    basePrice: num(best.link.basePrice),
    perDayPrice: num(best.link.perDayPrice),
    strikeBasePrice: num(best.link.strikeBasePrice),
    strikePerDayPrice: num(best.link.strikePerDayPrice),
    planPrices,
  };
}

/// The same, by area id rather than by point — for a patient who has switched
/// the app to a city instead of using their GPS position.
export async function resolveServiceAreaById(
  nursingServiceId: string,
  locationId: string,
): Promise<AreaPrices | null> {
  const link = await prisma.serviceLocation.findFirst({
    where: { nursingServiceId, locationId, isActive: true, location: { isActive: true } },
    include: { location: true },
  });
  if (!link) return null;

  return resolveServiceArea(nursingServiceId, link.location.centerLat, link.location.centerLng);
}

export interface PricedService {
  basePrice: number | null;
  perDayPrice: number | null;
  strikeBasePrice: number | null;
  strikePerDayPrice: number | null;
  /** Null when the price shown is the service's own, not an area's. */
  priceLocationId: string | null;
  priceLocationName: string | null;
}

/// The service's prices, overridden field by field by the area's own.
export function priceServiceForArea(
  service: { basePrice: unknown; perDayPrice: unknown; strikeBasePrice: unknown; strikePerDayPrice: unknown },
  area: AreaPrices | null,
): PricedService {
  const basePrice = area?.basePrice ?? num(service.basePrice);
  const perDayPrice = area?.perDayPrice ?? num(service.perDayPrice);
  // A strike belongs with the price it strikes through: an area that sets its
  // own price does not inherit the service's "was" price, which was struck
  // through a different figure.
  const strikeBase = area?.basePrice != null ? area.strikeBasePrice : num(service.strikeBasePrice);
  const strikePerDay = area?.perDayPrice != null ? area.strikePerDayPrice : num(service.strikePerDayPrice);

  return {
    basePrice,
    perDayPrice,
    strikeBasePrice: strikeOrNull(strikeBase, basePrice),
    strikePerDayPrice: strikeOrNull(strikePerDay, perDayPrice),
    priceLocationId: area?.locationId ?? null,
    priceLocationName: area?.locationName ?? null,
  };
}

/// One care package's price in an area, falling back to the package's own.
export function pricePlanForArea(
  plan: { id: string; price: unknown; strikePrice: unknown },
  area: AreaPrices | null,
): { price: number; strikePrice: number | null } {
  const areaPrice = area?.planPrices[plan.id];
  if (areaPrice) return { price: areaPrice.price, strikePrice: areaPrice.strikePrice };
  const price = num(plan.price) ?? 0;
  return { price, strikePrice: strikeOrNull(plan.strikePrice, price) };
}

/// { optionId: rate } as stored, keeping only positive numbers.
export function readShiftRates(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = num(v);
    if (n !== null && n > 0) out[k] = n;
  }
  return out;
}

/// A shift package's rate per shift in an area, for one of its shift options
/// (the first when [optionId] is not given), falling back to the option's own.
/// Null means "use the option's own rate".
export function planRatePerShiftForArea(
  plan: { id: string; ratePerShift?: unknown },
  area: AreaPrices | null,
  optionId?: string | null,
  isFirstOption = true,
): number | null {
  const row = area?.planPrices[plan.id];
  const byOption = optionId ? row?.shiftRates?.[optionId] : undefined;
  if (byOption != null && byOption > 0) return byOption;
  // The single area rate predates shift options and belongs to the first.
  if (isFirstOption && row?.ratePerShift != null && row.ratePerShift > 0) return row.ratePerShift;
  return null;
}
