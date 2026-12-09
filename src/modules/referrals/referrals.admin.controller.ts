import { NextFunction, Request, Response } from 'express';

import { ReferralsAdminService } from './referrals.admin.service';
import { logAudit } from '../../utils/logger';

/** The referral desk over HTTP. Admin only; every route is mounted behind it. */
export class ReferralsAdminController {
  static async overview(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const days = req.query.days ? Number(req.query.days) : 30;
      const overview = await ReferralsAdminService.overview(Number.isFinite(days) ? days : 30);
      res.status(200).json({ status: 'success', data: { overview } });
    } catch (error) {
      next(error);
    }
  }

  static async listReferrals(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await ReferralsAdminService.listReferrals({
        search: req.query.search?.toString(),
        converted: (req.query.converted?.toString() as 'ALL' | 'YES' | 'NO') ?? 'ALL',
        page: req.query.page ? Number(req.query.page) : undefined,
        pageSize: req.query.pageSize ? Number(req.query.pageSize) : undefined,
      });
      res.status(200).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async listCodes(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const codes = await ReferralsAdminService.listCodes({
        search: req.query.search?.toString(),
        active: (req.query.active?.toString() as 'ALL' | 'YES' | 'NO') ?? 'ALL',
      });
      res.status(200).json({ status: 'success', data: { codes } });
    } catch (error) {
      next(error);
    }
  }

  static async updateCode(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const code = await ReferralsAdminService.updateCode(req.params.id, {
        isActive: req.body.isActive,
        maxUsages: req.body.maxUsages,
      });
      logAudit('REFERRAL_CODE_UPDATE', req.user?.id ?? 'unknown', `Code ${code.code}`, req.ip);
      res.status(200).json({ status: 'success', data: { code } });
    } catch (error) {
      next(error);
    }
  }

  static async referrer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(200).json({ status: 'success', data: await ReferralsAdminService.referrer(req.params.userId) });
    } catch (error) {
      next(error);
    }
  }

  static async getSettings(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(200).json({ status: 'success', data: { settings: await ReferralsAdminService.getSettings() } });
    } catch (error) {
      next(error);
    }
  }

  static async updateSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const settings = await ReferralsAdminService.updateSettings(req.body ?? {});
      logAudit('REFERRAL_SETTINGS_UPDATE', req.user?.id ?? 'unknown', JSON.stringify(settings), req.ip);
      res.status(200).json({ status: 'success', data: { settings } });
    } catch (error) {
      next(error);
    }
  }
}
