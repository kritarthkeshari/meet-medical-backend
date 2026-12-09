import { Request, Response, NextFunction } from 'express';
import LocationsService, { LocationExportStatus } from './locations.service';
import { logAudit } from '../../utils/logger';
import ServiceabilityService from './serviceability.service';

export class LocationsController {
  // ── Public ─────────────────────────────────────────────────────────────────

  /**
   * Active locations. With lat/lng, narrows to the ones covering that point so a
   * client can show "we serve your area" without a second round trip.
   */
  static async getLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { lat, lng } = req.query as unknown as { lat?: number; lng?: number };

      if (lat !== undefined && lng !== undefined) {
        const matchedLocations = await ServiceabilityService.resolveCoverage(lat, lng);
        res.status(200).json({ status: 'success', data: { locations: matchedLocations } });
        return;
      }

      const locations = await LocationsService.list();
      res.status(200).json({ status: 'success', data: { locations } });
    } catch (e) { next(e); }
  }

  static async getServiceability(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { lat, lng, nursingServiceId } = req.query as unknown as {
        lat: number;
        lng: number;
        nursingServiceId?: string;
      };

      const result = await ServiceabilityService.check(lat, lng, { nursingServiceId });
      res.status(200).json({ status: 'success', data: result });
    } catch (e) { next(e); }
  }

  // ── Admin ──────────────────────────────────────────────────────────────────

  static async adminGetLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const locations = await LocationsService.list({ includeInactive: true });
      res.status(200).json({ status: 'success', data: { locations } });
    } catch (e) { next(e); }
  }

  static async createLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const location = await LocationsService.create(req.body);
      res.status(201).json({ status: 'success', data: { location } });
    } catch (e) { next(e); }
  }

  static async updateLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const location = await LocationsService.update(req.params.id, req.body);
      res.status(200).json({ status: 'success', data: { location } });
    } catch (e) { next(e); }
  }

  static async deleteLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await LocationsService.remove(req.params.id);
      res.status(200).json({
        status: 'success',
        message: result.deactivated
          ? 'Location has services attached, so it was deactivated instead of deleted.'
          : 'Location deleted.',
        data: result,
      });
    } catch (e) { next(e); }
  }

  static async getLocationServices(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await LocationsService.getLocationServices(req.params.id);
      res.status(200).json({ status: 'success', data });
    } catch (e) { next(e); }
  }

  static async getServiceLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await LocationsService.getServiceLocations(req.params.serviceId);
      res.status(200).json({ status: 'success', data });
    } catch (e) { next(e); }
  }

  static async setServiceLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await LocationsService.setServiceLocations(
        req.params.serviceId,
        req.body.locations
      );
      res.status(200).json({ status: 'success', data });
    } catch (e) { next(e); }
  }

  /** CSV download of locations, honouring the admin list's search/status filter. */
  static async exportLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { search, status } = req.query as { search?: string; status?: LocationExportStatus };
      const { csv } = await LocationsService.exportCsv({ search, status });
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="locations-${stamp}.csv"`);
      // BOM so Excel opens the UTF-8 file with the right encoding.
      res.status(200).send('﻿' + csv);
    } catch (e) { next(e); }
  }

  /** Validate (dryRun) or apply a CSV of locations; see LocationsService.importCsv. */
  static async importLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { csv, dryRun } = req.body as { csv: string; dryRun: boolean };
      const data = await LocationsService.importCsv(csv, dryRun);
      if (!dryRun) {
        logAudit(
          'LOCATIONS_IMPORT',
          req.user?.id ?? null,
          `created=${data.created} updated=${data.updated} skipped=${data.skipped} failed=${data.failed}`,
          req.ip
        );
      }
      res.status(200).json({ status: 'success', data });
    } catch (e) { next(e); }
  }

  /** Per-service link counts, so the admin list can flag unpublished services. */
  static async getServiceLinkCounts(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const counts = await LocationsService.getLinkCountsByService();
      res.status(200).json({ status: 'success', data: { counts } });
    } catch (e) { next(e); }
  }
}

export default LocationsController;
