import { BadRequestError } from '../../../../src/utils/errors';

// Mock prisma before importing the service under test.
jest.mock('../../../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    location: { findMany: jest.fn() },
    serviceLocation: { findMany: jest.fn() },
  },
}));

// Redis is unavailable in unit tests; make every call reject so the service
// exercises its documented database fallback.
jest.mock('../../../../src/utils/redis', () => ({
  __esModule: true,
  default: {
    get: jest.fn().mockRejectedValue(new Error('no redis')),
    set: jest.fn().mockRejectedValue(new Error('no redis')),
    del: jest.fn().mockRejectedValue(new Error('no redis')),
  },
}));

jest.mock('../../../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import ServiceabilityService from '../../../../src/modules/locations/serviceability.service';
import prisma from '../../../../src/utils/prisma';

const BBSR = { lat: 20.2961, lng: 85.8245 };

/**
 * A point due north of an origin by an exact distance. 1 degree of latitude is
 * ~111.195 km on the sphere the haversine helper assumes (R = 6371 km).
 */
function pointNorthOf(origin: { lat: number; lng: number }, km: number) {
  return { lat: origin.lat + km / 111.19492664455873, lng: origin.lng };
}

const location = (over: Partial<any> = {}) => ({
  id: 'loc-1',
  name: 'Bhubaneswar - Patia',
  city: 'Bhubaneswar',
  centerLat: BBSR.lat,
  centerLng: BBSR.lng,
  radiusKm: 15,
  ...over,
});

describe('ServiceabilityService', () => {
  beforeEach(() => {
    (prisma.location.findMany as jest.Mock).mockReset();
    (prisma.serviceLocation.findMany as jest.Mock).mockReset();
  });

  describe('resolveCoverage', () => {
    it('covers a point at the exact centre', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([location()]);

      const matches = await ServiceabilityService.resolveCoverage(BBSR.lat, BBSR.lng);

      expect(matches).toHaveLength(1);
      expect(matches[0].locationId).toBe('loc-1');
      expect(matches[0].distanceKm).toBeCloseTo(0, 3);
    });

    it('covers a point just inside the radius', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([location()]);
      const p = pointNorthOf(BBSR, 14.9);

      const matches = await ServiceabilityService.resolveCoverage(p.lat, p.lng);

      expect(matches).toHaveLength(1);
      expect(matches[0].distanceKm).toBeCloseTo(14.9, 1);
    });

    it('excludes a point just outside the radius', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([location()]);
      const p = pointNorthOf(BBSR, 15.1);

      const matches = await ServiceabilityService.resolveCoverage(p.lat, p.lng);

      expect(matches).toHaveLength(0);
    });

    it('returns matches nearest first', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([
        location({ id: 'far', centerLat: pointNorthOf(BBSR, 10).lat, radiusKm: 50 }),
        location({ id: 'near', radiusKm: 50 }),
      ]);

      const matches = await ServiceabilityService.resolveCoverage(BBSR.lat, BBSR.lng);

      expect(matches.map((m) => m.locationId)).toEqual(['near', 'far']);
    });

    it('is empty when no locations are configured', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([]);

      const matches = await ServiceabilityService.resolveCoverage(BBSR.lat, BBSR.lng);

      expect(matches).toEqual([]);
    });

    it('only ever queries active locations', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([]);

      await ServiceabilityService.resolveCoverage(BBSR.lat, BBSR.lng);

      expect(prisma.location.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { isActive: true } })
      );
    });
  });

  describe('resolveServiceCoverage', () => {
    const link = (over: Partial<any> = {}) => ({
      radiusKm: null,
      location: location(),
      ...over,
    });

    it('inherits the location radius when the link has no override', async () => {
      (prisma.serviceLocation.findMany as jest.Mock).mockResolvedValue([link()]);
      const p = pointNorthOf(BBSR, 12);

      const matches = await ServiceabilityService.resolveServiceCoverage(p.lat, p.lng, 'svc-1');

      expect(matches).toHaveLength(1);
      expect(matches[0].radiusKm).toBe(15);
    });

    it('honours an override narrower than the location radius', async () => {
      (prisma.serviceLocation.findMany as jest.Mock).mockResolvedValue([link({ radiusKm: 5 })]);
      const p = pointNorthOf(BBSR, 12);

      const matches = await ServiceabilityService.resolveServiceCoverage(p.lat, p.lng, 'svc-1');

      expect(matches).toHaveLength(0);
    });

    it('honours an override wider than the location radius', async () => {
      (prisma.serviceLocation.findMany as jest.Mock).mockResolvedValue([link({ radiusKm: 40 })]);
      const p = pointNorthOf(BBSR, 30);

      const matches = await ServiceabilityService.resolveServiceCoverage(p.lat, p.lng, 'svc-1');

      expect(matches).toHaveLength(1);
      expect(matches[0].radiusKm).toBe(40);
    });

    it('treats a service with no location links as serviceable nowhere', async () => {
      (prisma.serviceLocation.findMany as jest.Mock).mockResolvedValue([]);

      const matches = await ServiceabilityService.resolveServiceCoverage(
        BBSR.lat,
        BBSR.lng,
        'svc-unpublished'
      );

      expect(matches).toEqual([]);
    });

    it('excludes inactive links and inactive locations at the query level', async () => {
      (prisma.serviceLocation.findMany as jest.Mock).mockResolvedValue([]);

      await ServiceabilityService.resolveServiceCoverage(BBSR.lat, BBSR.lng, 'svc-1');

      expect(prisma.serviceLocation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { nursingServiceId: 'svc-1', isActive: true, location: { isActive: true } },
        })
      );
    });
  });

  describe('assertServiceable', () => {
    // SERVICE_BOOKING is enforced by default; LAB_BOOKING is not.
    it('passes for a covered point', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([location()]);

      await expect(
        ServiceabilityService.assertServiceable('SERVICE_BOOKING', BBSR.lat, BBSR.lng)
      ).resolves.toBeUndefined();
    });

    it('rejects an uncovered point on an enforced domain', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([location()]);
      const p = pointNorthOf(BBSR, 200);

      await expect(
        ServiceabilityService.assertServiceable('SERVICE_BOOKING', p.lat, p.lng)
      ).rejects.toThrow(BadRequestError);
    });

    it('names the nearest serviced area in the rejection', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([location()]);
      const p = pointNorthOf(BBSR, 200);

      await expect(
        ServiceabilityService.assertServiceable('SERVICE_BOOKING', p.lat, p.lng)
      ).rejects.toThrow(/Bhubaneswar - Patia/);
    });

    it('rejects missing coordinates on an enforced domain', async () => {
      await expect(
        ServiceabilityService.assertServiceable('NURSING_REQUEST', null, null)
      ).rejects.toThrow(BadRequestError);
    });

    it('only logs, never throws, on a domain that is not enforced yet', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([location()]);
      const p = pointNorthOf(BBSR, 200);

      await expect(
        ServiceabilityService.assertServiceable('LAB_BOOKING', p.lat, p.lng)
      ).resolves.toBeUndefined();
    });

    it('allows missing coordinates on a domain that is not enforced yet', async () => {
      await expect(
        ServiceabilityService.assertServiceable('PHARMACY_ORDER', undefined, undefined)
      ).resolves.toBeUndefined();
    });

    it('rejects everything when no locations exist at all', async () => {
      (prisma.location.findMany as jest.Mock).mockResolvedValue([]);

      await expect(
        ServiceabilityService.assertServiceable('SERVICE_BOOKING', BBSR.lat, BBSR.lng)
      ).rejects.toThrow(/not serving any areas yet/);
    });
  });
});
