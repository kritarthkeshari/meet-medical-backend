import { Request, Response, NextFunction } from 'express';
import { EquipmentService } from './equipment.service';
import { logAudit } from '../../utils/logger';

export class EquipmentController {
  static async createRental(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rental = await EquipmentService.createRental(req.user!.id, req.body);

      logAudit('CREATE_EQUIPMENT_RENTAL', req.user!.id, `Created equipment rental ${rental.id} for ${req.body.equipmentName}`, req.ip);

      res.status(201).json({
        status: 'success',
        data: { rental },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getMyRentals(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rentals = await EquipmentService.getRentals(req.user!.id, req.user!.role);

      res.status(200).json({
        status: 'success',
        data: { rentals },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getRentalById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const rental = await EquipmentService.getRentalById(req.user!.id, req.user!.role, id);

      res.status(200).json({
        status: 'success',
        data: { rental },
      });
    } catch (error) {
      next(error);
    }
  }

  static async updateRentalStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { status } = req.body;
      const rental = await EquipmentService.updateRentalStatus(req.user!.id, req.user!.role, id, status);

      logAudit('UPDATE_EQUIPMENT_RENTAL_STATUS', req.user!.id, `Updated equipment rental ${id} to ${status}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: `Rental status updated to ${status}`,
        data: { rental },
      });
    } catch (error) {
      next(error);
    }
  }

  static async returnEquipment(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const rental = await EquipmentService.returnEquipment(req.user!.id, req.user!.role, id);

      logAudit('RETURN_EQUIPMENT', req.user!.id, `Returned equipment rental ${id}. Final amount: ${rental.totalAmount}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: 'Equipment returned successfully',
        data: { rental },
      });
    } catch (error) {
      next(error);
    }
  }
}
