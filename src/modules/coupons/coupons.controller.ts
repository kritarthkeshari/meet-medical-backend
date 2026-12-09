import { Request, Response, NextFunction } from 'express';
import { CouponsService } from './coupons.service';

export class CouponsController {
  // ── Admin ──────────────────────────────────────────────────────────────────
  static async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const coupons = await CouponsService.list();
      res.status(200).json({ status: 'success', data: { coupons } });
    } catch (error) { next(error); }
  }

  static async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const coupon = await CouponsService.create(req.body);
      res.status(201).json({ status: 'success', data: { coupon } });
    } catch (error) { next(error); }
  }

  static async update(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const coupon = await CouponsService.update(req.params.id, req.body);
      res.status(200).json({ status: 'success', data: { coupon } });
    } catch (error) { next(error); }
  }

  static async remove(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await CouponsService.remove(req.params.id);
      res.status(200).json({ status: 'success', message: 'Coupon deleted' });
    } catch (error) { next(error); }
  }

  // ── Patient ────────────────────────────────────────────────────────────────
  static async listActive(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const serviceType = req.query.serviceType ? String(req.query.serviceType) : undefined;
      const orderValue = req.query.orderValue ? Number(req.query.orderValue) : undefined;
      const coupons = await CouponsService.listActive({ serviceType, orderValue, userId: req.user?.id });
      res.status(200).json({ status: 'success', data: { coupons } });
    } catch (error) { next(error); }
  }

  static async validate(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { code, orderValue, serviceType } = req.body;
      const result = await CouponsService.validate({
        code,
        orderValue: Number(orderValue),
        serviceType,
        userId: req.user?.id,
      });
      // Always 200: `valid` in the body tells the client the outcome. This keeps
      // an invalid-but-well-formed code out of the error pipeline.
      res.status(200).json({ status: 'success', data: result });
    } catch (error) { next(error); }
  }

  static async listExclusive(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const coupons = await CouponsService.listActive({ userId: req.user!.id, exclusiveOnly: true });
      res.status(200).json({ status: 'success', data: { coupons } });
    } catch (error) { next(error); }
  }

  static async redeem(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { code, orderValue, serviceType, bookingId } = req.body;
      const result = await CouponsService.redeem({
        code,
        orderValue: Number(orderValue),
        serviceType,
        bookingId,
        userId: req.user!.id,
      });
      res.status(200).json({ status: 'success', data: result });
    } catch (error) { next(error); }
  }
}
