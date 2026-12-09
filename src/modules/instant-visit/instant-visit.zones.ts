import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { zoneArea } from './instant-visit.pricing';

/**
 * Admin management of instant-visit zones.
 *
 * Most zones should be one of the areas already kept in Location Management,
 * so a city is defined once. Admin can still draw a new area here, and choose
 * to add it to Location Management at the same time.
 */

interface PriceFields {
  baseFee?: number;
  strikePrice?: number | null;
  platformCommission?: number;
  defaultBroadcastRadiusKm?: number;
  isActive?: boolean;
}

interface AreaFields {
  name: string;
  city: string;
  centerLat: number;
  centerLng: number;
  radiusKm: number;
}

export type CreateZoneInput = PriceFields & { baseFee: number; platformCommission: number } & (
  | { source: 'LOCATION'; locationId: string }
  | ({ source: 'CUSTOM'; saveToLocations?: boolean } & AreaFields)
);

const include = { location: true, _count: { select: { visits: true } } } as const;
type ZoneRow = Prisma.InstantVisitZoneGetPayload<{ include: typeof include }>;

/** A zone as admin sees it: where it is (live from its location), and its prices. */
function present(zone: ZoneRow) {
  const area = zoneArea(zone);
  const baseFee = Number(zone.baseFee);
  const commission = Number(zone.platformCommission);
  return {
    id: zone.id,
    source: zone.locationId ? 'LOCATION' : 'CUSTOM',
    locationId: zone.locationId,
    locationActive: zone.location ? zone.location.isActive : null,
    name: area.name,
    city: area.city,
    centerLat: area.centerLat,
    centerLng: area.centerLng,
    radiusKm: area.radiusKm,
    baseFee,
    strikePrice: zone.strikePrice != null ? Number(zone.strikePrice) : null,
    platformCommission: commission,
    doctorEarns: Math.max(0, baseFee - commission),
    defaultBroadcastRadiusKm: zone.defaultBroadcastRadiusKm,
    isActive: zone.isActive,
    // Off in Location Management means off here too.
    isLive: area.isActive,
    visits: zone._count.visits,
    updatedAt: zone.updatedAt,
  };
}

/** The price rules every save is held to, against the zone's resulting values. */
function assertPrices(p: { baseFee: number; strikePrice: number | null; platformCommission: number }) {
  if (p.strikePrice != null && p.strikePrice <= p.baseFee) {
    throw new BadRequestError('The strike-through price must be higher than the real price, or left empty.');
  }
  if (p.platformCommission > p.baseFee) {
    throw new BadRequestError('Docnity commission cannot be more than the real price.');
  }
}

export class InstantVisitZones {
  static async list() {
    const zones = await prisma.instantVisitZone.findMany({ include, orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }] });
    return zones.map(present);
  }

  /** Location Management areas, marking the ones that already have a zone. */
  static async locations() {
    const locations = await prisma.location.findMany({
      orderBy: [{ isActive: 'desc' }, { city: 'asc' }, { name: 'asc' }],
      select: {
        id: true, name: true, city: true, state: true, pincode: true, centerLat: true, centerLng: true,
        radiusKm: true, isActive: true, instantZone: { select: { id: true } },
      },
    });
    return locations.map(({ instantZone, ...l }) => ({ ...l, zoneId: instantZone?.id ?? null }));
  }

  static async create(input: CreateZoneInput) {
    const prices = {
      baseFee: input.baseFee,
      strikePrice: input.strikePrice ?? null,
      platformCommission: input.platformCommission,
    };
    assertPrices(prices);
    const common = {
      ...prices,
      defaultBroadcastRadiusKm: input.defaultBroadcastRadiusKm ?? 5,
      isActive: input.isActive ?? true,
    };

    if (input.source === 'LOCATION') {
      const location = await prisma.location.findUnique({ where: { id: input.locationId }, include: { instantZone: true } });
      if (!location) throw new NotFoundError('That location no longer exists.');
      if (location.instantZone) throw new ConflictError(`${location.name} already has an instant-visit zone. Edit that one instead.`);
      const zone = await prisma.instantVisitZone.create({
        data: {
          ...common, locationId: location.id, name: location.name, city: location.city,
          centerLat: location.centerLat, centerLng: location.centerLng, radiusKm: location.radiusKm,
        },
        include,
      });
      return present(zone);
    }

    const area = { name: input.name, city: input.city, centerLat: input.centerLat, centerLng: input.centerLng, radiusKm: input.radiusKm };
    const zone = await prisma.$transaction(async (tx) => {
      const location = input.saveToLocations ? await tx.location.create({ data: area }) : null;
      return tx.instantVisitZone.create({ data: { ...common, ...area, locationId: location?.id ?? null }, include });
    });
    return present(zone);
  }

  static async update(id: string, input: PriceFields & Partial<AreaFields>) {
    const zone = await prisma.instantVisitZone.findUnique({ where: { id } });
    if (!zone) throw new NotFoundError('Zone not found.');
    const touchesArea = ['name', 'city', 'centerLat', 'centerLng', 'radiusKm'].some((k) => (input as any)[k] !== undefined);
    if (touchesArea && zone.locationId) {
      throw new BadRequestError('This zone follows its area in Location Management. Change the area there.');
    }
    assertPrices({
      baseFee: input.baseFee ?? Number(zone.baseFee),
      strikePrice: input.strikePrice !== undefined ? input.strikePrice : zone.strikePrice != null ? Number(zone.strikePrice) : null,
      platformCommission: input.platformCommission ?? Number(zone.platformCommission),
    });
    const updated = await prisma.instantVisitZone.update({ where: { id }, data: input, include });
    return present(updated);
  }

  static async remove(id: string) {
    const zone = await prisma.instantVisitZone.findUnique({ where: { id }, include: { _count: { select: { visits: true } } } });
    if (!zone) throw new NotFoundError('Zone not found.');
    // A zone that has priced real visits stays as their record; it is switched
    // off instead of deleted. Its location in Location Management is untouched.
    if (zone._count.visits > 0) {
      await prisma.instantVisitZone.update({ where: { id }, data: { isActive: false } });
      return { deleted: false, deactivated: true };
    }
    await prisma.instantVisitZone.delete({ where: { id } });
    return { deleted: true };
  }
}
