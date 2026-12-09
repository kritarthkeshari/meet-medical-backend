import { Request, Response, NextFunction } from 'express';
import { PharmacyService } from './pharmacy.service';
import { logAudit } from '../../utils/logger';

export class PharmacyController {
  static async createOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const order = await PharmacyService.createOrder(req.user!.id, req.body);

      logAudit('CREATE_PHARMACY_ORDER', req.user!.id, `Created pharmacy order ${order.id}`, req.ip);

      res.status(201).json({
        status: 'success',
        data: { order },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getCategories(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const categories = await PharmacyService.getCategories();
      res.status(200).json({ status: 'success', data: { categories } });
    } catch (error) {
      next(error);
    }
  }

  static async getProducts(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { categoryId, search } = req.query;
      const products = await PharmacyService.getProducts({
        categoryId: categoryId as string,
        search: search as string,
      });
      res.status(200).json({ status: 'success', data: { products } });
    } catch (error) {
      next(error);
    }
  }

  static async getMyOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const orders = await PharmacyService.getOrders(req.user!.id, req.user!.role);

      res.status(200).json({
        status: 'success',
        data: { orders },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getOrderById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const order = await PharmacyService.getOrderById(req.user!.id, req.user!.role, id);

      res.status(200).json({
        status: 'success',
        data: { order },
      });
    } catch (error) {
      next(error);
    }
  }

  static async updateOrderStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { status } = req.body;
      const order = await PharmacyService.updateOrderStatus(req.user!.id, req.user!.role, id, status);

      logAudit('UPDATE_PHARMACY_ORDER_STATUS', req.user!.id, `Updated pharmacy order ${id} to ${status}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: `Order status updated to ${status}`,
        data: { order },
      });
    } catch (error) {
      next(error);
    }
  }

  static async assignVendor(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { vendorId } = req.body;
      const order = await PharmacyService.assignVendor(id, vendorId);

      logAudit('ASSIGN_PHARMACY_VENDOR', req.user!.id, `Assigned vendor ${vendorId} to pharmacy order ${id}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: 'Vendor assigned to order',
        data: { order },
      });
    } catch (error) {
      next(error);
    }
  }
}
