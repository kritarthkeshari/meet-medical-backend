import { Request, Response, NextFunction } from 'express';
import { RadiusRequestStatus } from '@prisma/client';
import RadiusService from './radius.service';

export class RadiusController {
  // ── Staff ──────────────────────────────────────────────────────────────────

  static async getMyRadius(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const radius = await RadiusService.getMyRadius(req.user!.id);
      res.status(200).json({ status: 'success', data: { radius } });
    } catch (e) { next(e); }
  }

  static async createRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const request = await RadiusService.createRequest(req.user!.id, req.body);
      res.status(201).json({ status: 'success', data: { request } });
    } catch (e) { next(e); }
  }

  static async getMyRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const requests = await RadiusService.getMyRequests(req.user!.id);
      res.status(200).json({ status: 'success', data: { requests } });
    } catch (e) { next(e); }
  }

  // ── Admin ──────────────────────────────────────────────────────────────────

  static async listRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const [requests, stats] = await Promise.all([
        RadiusService.listRequests({
          status: req.query.status as RadiusRequestStatus | undefined,
          staffId: req.query.staffId as string | undefined,
        }),
        RadiusService.getRequestStats(),
      ]);
      res.status(200).json({ status: 'success', data: { requests, stats } });
    } catch (e) { next(e); }
  }

  static async approveRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const request = await RadiusService.approveRequest(
        req.user!.id,
        req.params.id,
        req.body.reviewNote
      );
      res.status(200).json({ status: 'success', data: { request } });
    } catch (e) { next(e); }
  }

  static async rejectRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const request = await RadiusService.rejectRequest(
        req.user!.id,
        req.params.id,
        req.body.reviewNote
      );
      res.status(200).json({ status: 'success', data: { request } });
    } catch (e) { next(e); }
  }

  static async setStaffRadius(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const staff = await RadiusService.setStaffRadius(req.user!.id, req.params.staffId, req.body);
      res.status(200).json({ status: 'success', data: { staff } });
    } catch (e) { next(e); }
  }
}

export default RadiusController;
