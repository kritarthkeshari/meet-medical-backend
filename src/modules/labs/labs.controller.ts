import { Request, Response, NextFunction } from 'express';
import { LabsService } from './labs.service';
import { logAudit } from '../../utils/logger';

export class LabsController {
  static async bookLabTest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const booking = await LabsService.createBooking(req.user!.id, req.body);

      logAudit('CREATE_LAB_BOOKING', req.user!.id, `Created lab booking ${booking.id} for ${req.body.testPackage}`, req.ip);

      res.status(201).json({
        status: 'success',
        data: { booking },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getMyLabBookings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const bookings = await LabsService.getBookings(req.user!.id, req.user!.role);

      res.status(200).json({
        status: 'success',
        data: { bookings },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getLabBookingById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const booking = await LabsService.getBookingById(req.user!.id, req.user!.role, id);

      res.status(200).json({
        status: 'success',
        data: { booking },
      });
    } catch (error) {
      next(error);
    }
  }

  static async updateLabBookingStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { status } = req.body;
      const booking = await LabsService.updateBookingStatus(req.user!.id, req.user!.role, id, status);

      logAudit('UPDATE_LAB_BOOKING_STATUS', req.user!.id, `Updated lab booking ${id} to ${status}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: `Lab booking status updated to ${status}`,
        data: { booking },
      });
    } catch (error) {
      next(error);
    }
  }

  static async uploadReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { reportUrl } = req.body;
      const booking = await LabsService.uploadReport(req.user!.id, req.user!.role, id, reportUrl);

      logAudit('UPLOAD_LAB_REPORT', req.user!.id, `Uploaded report for lab booking ${id}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: 'Lab report uploaded and booking marked as completed',
        data: { booking },
      });
    } catch (error) {
      next(error);
    }
  }
}
