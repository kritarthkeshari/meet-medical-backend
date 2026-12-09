import { Request, Response, NextFunction } from 'express';
import PartnerDashboardService, { StatsPeriod } from './partner-dashboard.service';

const PERIODS: StatsPeriod[] = ['week', 'month', 'all'];

export class PartnerDashboardController {
  static async getStats(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const raw = String(req.query.period || 'week').toLowerCase() as StatsPeriod;
      const period = PERIODS.includes(raw) ? raw : 'week';

      const stats = await PartnerDashboardService.getStats(req.user!.id, period);
      res.status(200).json({ status: 'success', data: { stats } });
    } catch (e) { next(e); }
  }
}

export default PartnerDashboardController;
