import { Request, Response, NextFunction } from 'express';
import { AppServicesService } from './app-services.service';

export class AppServicesController {
  static async search(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (q.length > 80) { res.status(400).json({ status: 'fail', message: 'Search query is too long.' }); return; }
      const page = Number(req.query.page ?? 1);
      const limit = Number(req.query.limit ?? 12);
      if (!Number.isInteger(page) || page < 1 || page > 1000 || !Number.isInteger(limit) || limit < 1 || limit > 30) {
        res.status(400).json({ status: 'fail', message: 'Invalid pagination.' }); return;
      }
      const data = await AppServicesService.searchServices(q, page, limit);
      res.status(200).json({ status: 'success', data });
    } catch (error) { next(error); }
  }
  static async getInstantBooking(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { source, items } = await AppServicesService.getInstantBookingConfig();
      res.status(200).json({ status: 'success', data: { source, items } });
    } catch (error) { next(error); }
  }

  static async getInstantBookingAdmin(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(200).json({ status: 'success', data: await AppServicesService.getInstantBookingConfig() });
    } catch (error) { next(error); }
  }

  static async saveInstantBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await AppServicesService.saveInstantBooking(req.body?.serviceIds);
      res.status(200).json({ status: 'success', data });
    } catch (error) { next(error); }
  }
  static async getAll(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const includeInactive = req.query.includeInactive === 'true';
      const categories = await AppServicesService.getAllCategories(includeInactive);
      res.status(200).json({ status: 'success', data: { categories } });
    } catch (error) {
      next(error);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const category = await AppServicesService.createCategory(req.body);
      res.status(201).json({ status: 'success', data: { category } });
    } catch (error) {
      next(error);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const category = await AppServicesService.updateCategory(id, req.body);
      res.status(200).json({ status: 'success', data: { category } });
    } catch (error) {
      next(error);
    }
  }

  static async remove(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      await AppServicesService.deleteCategory(id);
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  }
}
