import prisma from '../../utils/prisma';
import { isShiftPackage, priceShiftPackage, readShiftOptions } from '../nursing/shift-package-pricing';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { Prisma } from '@prisma/client';
import { calculateHaversineDistance } from '../../utils/pricing';
import ServiceabilityService from './serviceability.service';
import { CsvFormatError, ImportPlan, locationsToCsv, planLocationImport } from './locations-csv';

export type LocationExportStatus = 'all' | 'active' | 'inactive' | 'no-services';

/** Rows written per transaction during an import. */
const IMPORT_BATCH_SIZE = 100;

/**
 * A money field from an admin form: a number to store, or null for "not set".
 * An empty string, a blank input and a nonsense value all mean the same thing —
 * leave it unpriced and fall back to the service's own price.
 */
function money(value: unknown): Prisma.Decimal | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return new Prisma.Decimal(n.toFixed(2));
}

/** Admin CRUD over serviceable areas, plus the service↔location assignment. */
export class LocationsService {
  static async list(params: { includeInactive?: boolean } = {}) {
    const where: Prisma.LocationWhereInput = {};
    if (!params.includeInactive) where.isActive = true;

    return prisma.location.findMany({
      where,
      orderBy: [{ city: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { serviceLinks: true } } },
    });
  }

  static async getById(id: string) {
    const location = await prisma.location.findUnique({
      where: { id },
      include: { _count: { select: { serviceLinks: true } } },
    });
    if (!location) throw new NotFoundError('Location not found');
    return location;
  }

  static async create(data: {
    name: string;
    city: string;
    state?: string;
    pincode?: string;
    centerLat: number;
    centerLng: number;
    radiusKm: number;
    isActive: boolean;
  }) {
    const location = await prisma.location.create({
      data: {
        name: data.name,
        city: data.city,
        state: data.state ?? null,
        pincode: data.pincode ?? null,
        centerLat: data.centerLat,
        centerLng: data.centerLng,
        radiusKm: data.radiusKm,
        isActive: data.isActive,
      },
    });

    await ServiceabilityService.invalidateCache();
    return location;
  }

  static async update(id: string, data: Prisma.LocationUpdateInput) {
    const existing = await prisma.location.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Location not found');

    const location = await prisma.location.update({ where: { id }, data });

    await ServiceabilityService.invalidateCache();
    return location;
  }

  /**
   * Deactivates rather than deletes when services are still attached — hard
   * deleting would cascade the ServiceLocation rows away and silently unpublish
   * those services with no audit trail.
   */
  static async remove(id: string) {
    const existing = await prisma.location.findUnique({
      where: { id },
      include: { _count: { select: { serviceLinks: true } } },
    });
    if (!existing) throw new NotFoundError('Location not found');

    if (existing._count.serviceLinks > 0) {
      const location = await prisma.location.update({
        where: { id },
        data: { isActive: false },
      });
      await ServiceabilityService.invalidateCache();
      return { deleted: false, deactivated: true, location };
    }

    await prisma.location.delete({ where: { id } });
    await ServiceabilityService.invalidateCache();
    return { deleted: true, deactivated: false, location: existing };
  }

  // ── CSV export / import ────────────────────────────────────────────────────

  /** Same filters as the admin list: free-text search and status. */
  static async exportCsv(filters: { search?: string; status?: LocationExportStatus } = {}) {
    const where: Prisma.LocationWhereInput = {};
    const q = filters.search?.trim();
    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { city: { contains: q, mode: 'insensitive' } },
        { state: { contains: q, mode: 'insensitive' } },
        { pincode: { contains: q, mode: 'insensitive' } },
      ];
    }
    if (filters.status === 'active') where.isActive = true;
    if (filters.status === 'inactive') where.isActive = false;
    if (filters.status === 'no-services') where.serviceLinks = { none: {} };

    const locations = await prisma.location.findMany({
      where,
      orderBy: [{ city: 'asc' }, { name: 'asc' }],
    });
    return { csv: locationsToCsv(locations), count: locations.length };
  }

  /**
   * Validates every row against the current locations, then (unless dryRun)
   * writes the valid ones in batched transactions. Invalid rows never block the
   * valid ones; a batch that fails at the database is reported row by row.
   */
  static async importCsv(csv: string, dryRun: boolean) {
    const existing = await prisma.location.findMany({
      select: {
        id: true, name: true, city: true, state: true, pincode: true,
        centerLat: true, centerLng: true, radiusKm: true, isActive: true,
      },
    });

    let plan: ImportPlan;
    try {
      plan = planLocationImport(csv, existing);
    } catch (e) {
      if (e instanceof CsvFormatError) throw new BadRequestError(e.message);
      throw e;
    }

    const result = {
      dryRun,
      rows: plan.rows,
      summary: plan.summary,
      created: 0,
      updated: 0,
      skipped: plan.summary.skip,
      failed: plan.summary.error,
    };
    if (dryRun) return result;

    const writes = plan.rows.filter((r) => r.action === 'create' || r.action === 'update');
    for (let i = 0; i < writes.length; i += IMPORT_BATCH_SIZE) {
      const batch = writes.slice(i, i + IMPORT_BATCH_SIZE);
      try {
        await prisma.$transaction(
          batch.map((r) =>
            r.action === 'create'
              ? prisma.location.create({ data: r.data! })
              : prisma.location.update({ where: { id: r.id! }, data: r.changes! })
          )
        );
        for (const r of batch) {
          if (r.action === 'create') result.created++;
          else result.updated++;
        }
      } catch (e) {
        const message = e instanceof Error ? e.message.split('\n').pop() || e.message : 'Database error';
        for (const r of batch) {
          r.errors.push(`Not saved: ${message}`);
          r.action = 'error';
          result.failed++;
        }
      }
    }

    if (result.created + result.updated > 0) await ServiceabilityService.invalidateCache();
    return result;
  }

  // ── Service ↔ location assignment ──────────────────────────────────────────

  static async getServiceLocations(nursingServiceId: string) {
    const service = await prisma.nursingService.findUnique({
      where: { id: nursingServiceId },
      select: { id: true, name: true },
    });
    if (!service) throw new NotFoundError('Service not found');

    const [links, planPrices] = await Promise.all([
      prisma.serviceLocation.findMany({
        where: { nursingServiceId },
        include: { location: true },
        orderBy: { createdAt: 'asc' },
      }),
      // Package prices per area, so the service form can show the grid it saved.
      prisma.carePlanLocationPrice.findMany({
        where: { carePlan: { nursingServiceId } },
        select: { carePlanId: true, locationId: true, price: true, strikePrice: true, ratePerShift: true, shiftRates: true, carePlan: { select: { name: true } } },
      }),
    ]);

    return {
      service,
      links,
      planPrices: planPrices.map((p) => ({
        carePlanId: p.carePlanId,
        carePlanName: p.carePlan.name,
        locationId: p.locationId,
        price: Number(p.price),
        strikePrice: p.strikePrice === null ? null : Number(p.strikePrice),
        ratePerShift: p.ratePerShift === null ? null : Number(p.ratePerShift),
        shiftRates: p.shiftRates ?? null,
      })),
    };
  }

  static async getLocationServices(locationId: string) {
    const location = await this.getById(locationId);

    const links = await prisma.serviceLocation.findMany({
      where: { locationId },
      include: { nursingService: { select: { id: true, name: true, type: true, isActive: true } } },
      orderBy: { createdAt: 'asc' },
    });

    return { location, links };
  }

  /**
   * Replaces a service's entire location set in one transaction. Rows absent from
   * the payload are removed, so an empty array unpublishes the service everywhere.
   */
  static async setServiceLocations(
    nursingServiceId: string,
    locations: Array<{
      locationId: string;
      radiusKm?: number | null;
      basePrice?: number | null;
      perDayPrice?: number | null;
      strikeBasePrice?: number | null;
      strikePerDayPrice?: number | null;
    }>
  ) {
    const service = await prisma.nursingService.findUnique({ where: { id: nursingServiceId } });
    if (!service) throw new NotFoundError('Service not found');

    const locationIds = locations.map((l) => l.locationId);
    const unique = new Set(locationIds);
    if (unique.size !== locationIds.length) {
      throw new BadRequestError('A location may only be assigned to a service once');
    }

    if (locationIds.length > 0) {
      const found = await prisma.location.count({ where: { id: { in: locationIds } } });
      if (found !== locationIds.length) {
        throw new BadRequestError('One or more locations do not exist');
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.serviceLocation.deleteMany({ where: { nursingServiceId } });
      if (locations.length > 0) {
        await tx.serviceLocation.createMany({
          data: locations.map((l) => ({
            nursingServiceId,
            locationId: l.locationId,
            radiusKm: l.radiusKm ?? null,
            // A price left empty means "charge the service's own price here",
            // so an area only has to state what differs.
            basePrice: money(l.basePrice),
            perDayPrice: money(l.perDayPrice),
            strikeBasePrice: money(l.strikeBasePrice),
            strikePerDayPrice: money(l.strikePerDayPrice),
          })),
        });
      }
    });

    await ServiceabilityService.invalidateCache();
    return this.getServiceLocations(nursingServiceId);
  }

  /**
   * Replaces the per-area prices of a service's care packages.
   *
   * Packages are matched by name, not by id: the service form recreates its
   * packages on every save, so the ids the admin screen sent no longer exist by
   * the time this runs. A package priced only once keeps that one price
   * everywhere, which is what leaving the area columns empty means.
   */
  static async setCarePlanLocationPrices(
    nursingServiceId: string,
    plans: Array<{
      name?: string;
      locationPrices?: Array<{ locationId: string; price?: number | null; strikePrice?: number | null; ratePerShift?: number | null; shiftRates?: Record<string, unknown> | null }>;
    }>
  ) {
    const saved = await prisma.carePlan.findMany({ where: { nursingServiceId } });
    const byName = new Map(saved.map((p) => [p.name.trim().toLowerCase(), p]));

    const rows: Array<{ carePlanId: string; locationId: string; price: Prisma.Decimal; strikePrice: Prisma.Decimal | null; ratePerShift: Prisma.Decimal | null; shiftRates: Prisma.InputJsonValue | typeof Prisma.DbNull }> = [];
    for (const plan of plans) {
      const savedPlan = byName.get((plan.name ?? '').trim().toLowerCase());
      if (!savedPlan || !Array.isArray(plan.locationPrices)) continue;
      const shift = isShiftPackage(savedPlan as any);
      for (const entry of plan.locationPrices) {
        if (!entry.locationId) continue;
        if (shift) {
          // A shift package is priced per shift in an area, shift by shift;
          // the stored price (the cheapest shift's) is worked out, never typed in.
          const options = readShiftOptions(savedPlan as any);
          const rates: Record<string, number> = {};
          for (const [k, v] of Object.entries(entry.shiftRates ?? {})) {
            const n = Number(v);
            if (options.some((o) => o.id === k) && Number.isFinite(n) && n > 0) rates[k] = n;
          }
          const single = money(entry.ratePerShift);
          if (single !== null && Number(single) > 0 && options[0] && rates[options[0].id] == null) rates[options[0].id] = Number(single);
          if (Object.keys(rates).length === 0) continue;
          const final = Math.min(...options.map((o) =>
            priceShiftPackage(savedPlan as any, { option: o, ratePerShift: rates[o.id] ?? null }).finalPrice));
          const firstRate = options[0] ? rates[options[0].id] : undefined;
          rows.push({
            carePlanId: savedPlan.id,
            locationId: entry.locationId,
            price: new Prisma.Decimal(final),
            strikePrice: money(entry.strikePrice),
            ratePerShift: firstRate != null ? new Prisma.Decimal(firstRate) : null,
            shiftRates: rates,
          });
          continue;
        }
        const price = money(entry.price);
        if (price === null) continue;
        rows.push({ carePlanId: savedPlan.id, locationId: entry.locationId, price, strikePrice: money(entry.strikePrice), ratePerShift: null, shiftRates: Prisma.DbNull });
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.carePlanLocationPrice.deleteMany({ where: { carePlan: { nursingServiceId } } });
      if (rows.length > 0) {
        await tx.carePlanLocationPrice.createMany({ data: rows, skipDuplicates: true });
      }
    });

    return rows.length;
  }

  /**
   * Location-link counts keyed by service id. The admin service list uses this to
   * flag services published nowhere, which are invisible to every customer.
   */
  static async getLinkCountsByService(): Promise<Record<string, number>> {
    const grouped = await prisma.serviceLocation.groupBy({
      by: ['nursingServiceId'],
      where: { isActive: true, location: { isActive: true } },
      _count: { _all: true },
    });

    return grouped.reduce<Record<string, number>>((acc, row) => {
      acc[row.nursingServiceId] = row._count._all;
      return acc;
    }, {});
  }

  /** Ids of services published at a point — used to filter the customer catalogue. */
  static async getServiceIdsCovering(lat: number, lng: number): Promise<string[]> {
    const links = await prisma.serviceLocation.findMany({
      where: { isActive: true, location: { isActive: true } },
      select: {
        nursingServiceId: true,
        radiusKm: true,
        location: { select: { centerLat: true, centerLng: true, radiusKm: true } },
      },
    });

    const covering = new Set<string>();

    for (const link of links) {
      const effectiveRadiusKm = link.radiusKm ?? link.location.radiusKm;
      const distanceKm = calculateHaversineDistance(
        lat,
        lng,
        link.location.centerLat,
        link.location.centerLng
      );
      if (distanceKm <= effectiveRadiusKm) covering.add(link.nursingServiceId);
    }

    return [...covering];
  }
}

export default LocationsService;
