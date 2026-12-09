import { InstantChargeType, Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { calculateHaversineDistance } from '../../utils/pricing';
import { BadRequestError } from '../../utils/errors';

/**
 * What an instant home visit costs at a given address, at a given moment.
 *
 * The price is decided only here, on the server, from the zone the address
 * falls in plus whichever extra charges apply right now. The app is shown this
 * quote and must send the same total back when booking; if admin changed a fee
 * in between, the booking is refused rather than charged at a price the patient
 * never saw.
 */

/** India has one time zone and no daylight saving, so a fixed offset is exact. */
const IST_OFFSET_MINUTES = 5 * 60 + 30;

const money = (value: number): number => Math.round(value * 100) / 100;
/** What the patient pays is quoted in whole rupees, as every checkout in the app is. */
const rupees = (value: number): number => Math.round(value);

/** Minutes after midnight IST for an instant. */
export function istMinuteOfDay(at: Date): number {
  const minutes = Math.floor(at.getTime() / 60_000) + IST_OFFSET_MINUTES;
  return ((minutes % 1440) + 1440) % 1440;
}

/**
 * Whether a charge's daily window covers this minute. A window whose end is
 * before its start wraps midnight, so 22:00–06:00 is one night, not nothing.
 * The start is inclusive and the end exclusive.
 */
export function windowCovers(startMinute: number | null, endMinute: number | null, minute: number): boolean {
  if (startMinute == null || endMinute == null) return true;
  if (startMinute === endMinute) return true;
  if (startMinute < endMinute) return minute >= startMinute && minute < endMinute;
  return minute >= startMinute || minute < endMinute;
}

export interface ChargeRule {
  id: string;
  label: string;
  chargeType: InstantChargeType | 'FLAT' | 'PERCENT';
  value: number | string | Prisma.Decimal;
  startMinute: number | null;
  endMinute: number | null;
}

export interface QuoteLine {
  id: string;
  label: string;
  amount: number;
}

export interface PriceBreakdown {
  baseFee: number;
  /** The "was" price for the visit, shown struck through; null when not higher. */
  strikeBaseFee: number | null;
  charges: QuoteLine[];
  total: number;
  doctorFee: number;
  platformCommission: number;
}

type Money = number | string | Prisma.Decimal;

/**
 * Pure arithmetic: base fee, the charges that apply now, and the split.
 *
 * The doctor earns the base fee less Docnity's flat commission. Extra charges
 * (night surcharge, convenience fee…) are Docnity's, so they never change what
 * the doctor makes.
 */
export function priceFor(
  zone: { baseFee: Money; platformCommission: Money; strikePrice?: Money | null },
  rules: ChargeRule[],
  at: Date,
): PriceBreakdown {
  const baseFee = rupees(Number(zone.baseFee));
  const minute = istMinuteOfDay(at);
  const charges: QuoteLine[] = [];
  for (const rule of rules) {
    if (!windowCovers(rule.startMinute, rule.endMinute, minute)) continue;
    const value = Number(rule.value);
    const amount = rupees(rule.chargeType === 'PERCENT' ? (baseFee * value) / 100 : value);
    if (amount > 0) charges.push({ id: rule.id, label: rule.label, amount });
  }
  const total = baseFee + charges.reduce((sum, c) => sum + c.amount, 0);
  const commission = Math.min(baseFee, Math.max(0, money(Number(zone.platformCommission))));
  const doctorFee = money(baseFee - commission);
  const strike = zone.strikePrice == null ? null : rupees(Number(zone.strikePrice));
  return {
    baseFee,
    strikeBaseFee: strike != null && strike > baseFee ? strike : null,
    charges,
    total,
    doctorFee,
    // Docnity's flat commission plus every extra charge.
    platformCommission: money(total - doctorFee),
  };
}

export interface InstantQuote extends PriceBreakdown {
  zone: { id: string; name: string; city: string; distanceKm: number; defaultBroadcastRadiusKm: number };
  quotedAt: string;
}

/**
 * Where a zone is. A zone made from a Location Management area follows that
 * area — moving or switching off the location moves or switches off the zone.
 */
export function zoneArea(zone: {
  name: string; city: string; centerLat: number; centerLng: number; radiusKm: number; isActive: boolean;
  location?: { name: string; city: string; centerLat: number; centerLng: number; radiusKm: number; isActive: boolean } | null;
}) {
  const l = zone.location;
  return l
    ? { name: l.name, city: l.city, centerLat: l.centerLat, centerLng: l.centerLng, radiusKm: l.radiusKm, isActive: zone.isActive && l.isActive }
    : { name: zone.name, city: zone.city, centerLat: zone.centerLat, centerLng: zone.centerLng, radiusKm: zone.radiusKm, isActive: zone.isActive };
}

/** The active zone covering a point, nearest centre first, or null. */
export async function resolveZone(lat: number, lng: number) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const zones = await prisma.instantVisitZone.findMany({ where: { isActive: true }, include: { location: true } });
  let best: { zone: (typeof zones)[number]; area: ReturnType<typeof zoneArea>; distanceKm: number } | null = null;
  for (const zone of zones) {
    const area = zoneArea(zone);
    if (!area.isActive) continue;
    const distanceKm = calculateHaversineDistance(lat, lng, area.centerLat, area.centerLng);
    if (distanceKm > area.radiusKm) continue;
    if (!best || distanceKm < best.distanceKm) best = { zone, area, distanceKm };
  }
  return best;
}

/** The quote for a point, or a clear refusal when no zone covers it. */
export async function quoteInstantVisit(lat: number, lng: number, at: Date = new Date()): Promise<InstantQuote> {
  const match = await resolveZone(lat, lng);
  if (!match) {
    throw new BadRequestError('Instant home visits are not available at this address yet. You can still book a scheduled visit.');
  }
  const rules = await prisma.instantVisitCharge.findMany({
    where: { isActive: true, OR: [{ zoneId: null }, { zoneId: match.zone.id }] },
    orderBy: { createdAt: 'asc' },
  });
  return {
    ...priceFor(match.zone, rules, at),
    zone: {
      id: match.zone.id,
      name: match.area.name,
      city: match.area.city,
      distanceKm: Math.round(match.distanceKm * 100) / 100,
      defaultBroadcastRadiusKm: match.zone.defaultBroadcastRadiusKm,
    },
    quotedAt: at.toISOString(),
  };
}

/**
 * The price in one zone, for admin to check a setup without coordinates.
 * Works for a zone that is switched off too, so a price can be checked before
 * going live. `at` previews the charges in force at another time of day.
 */
export async function quoteZone(zoneId: string, at: Date = new Date()) {
  const zone = await prisma.instantVisitZone.findUnique({ where: { id: zoneId }, include: { location: true } });
  if (!zone) throw new BadRequestError('That zone no longer exists.');
  const area = zoneArea(zone);
  const rules = await prisma.instantVisitCharge.findMany({
    where: { isActive: true, OR: [{ zoneId: null }, { zoneId }] },
    orderBy: { createdAt: 'asc' },
  });
  return {
    ...priceFor(zone, rules, at),
    zone: { id: zone.id, name: area.name, city: area.city, isLive: area.isActive, distanceKm: 0, defaultBroadcastRadiusKm: zone.defaultBroadcastRadiusKm },
    commission: Math.min(rupees(Number(zone.baseFee)), Math.max(0, Number(zone.platformCommission))),
    quotedAt: at.toISOString(),
  };
}

/**
 * Whether instant visits reach a point, answered without an error either way —
 * for the app to check an address the moment the patient picks it.
 */
export async function instantAvailability(lat: number, lng: number, at: Date = new Date()) {
  const match = await resolveZone(lat, lng);
  if (!match) {
    return {
      available: false as const,
      message: 'Instant home visits are not available at this address yet. You can still book a scheduled visit.',
    };
  }
  const quote = await quoteInstantVisit(lat, lng, at);
  return {
    available: true as const,
    zone: { name: quote.zone.name, city: quote.zone.city },
    baseFee: quote.baseFee,
    strikeBaseFee: quote.strikeBaseFee,
    total: quote.total,
  };
}
