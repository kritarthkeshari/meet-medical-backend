import { Request, Response, NextFunction } from 'express';
import { AnalyticsService } from './analytics.service';

export class AnalyticsController {
  static async getDashboardOverview(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const overview = await AnalyticsService.getDashboardOverview();

      res.status(200).json({
        status: 'success',
        data: { overview },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getRevenueAnalytics(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const days = parseInt(req.query.days as string) || 30;
      const revenue = await AnalyticsService.getRevenueAnalytics(days);

      res.status(200).json({
        status: 'success',
        data: { revenue },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getServiceAnalytics(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const services = await AnalyticsService.getServiceAnalytics();

      res.status(200).json({
        status: 'success',
        data: { services },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getStaffPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const limit = parseInt(req.query.limit as string) || 20;
      const performance = await AnalyticsService.getStaffPerformance(limit);

      res.status(200).json({
        status: 'success',
        data: { performance },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getUserGrowth(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const days = parseInt(req.query.days as string) || 30;
      const growth = await AnalyticsService.getUserGrowth(days);

      res.status(200).json({
        status: 'success',
        data: { growth },
      });
    } catch (error) {
      next(error);
    }
  }
}
