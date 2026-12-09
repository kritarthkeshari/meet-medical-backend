import { Request, Response, NextFunction } from 'express';
import { Role } from '@prisma/client';
import { BookingsService } from './bookings.service';
import { logAudit } from '../../utils/logger';
import VisitSummaryService from './visit-summary.service';
import { onBookingFailed } from '../crm/lead-capture.service';

export class BookingsController {
  static async createBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const booking = await BookingsService.createBooking(req.user!.id, req.body);
      
      logAudit('CREATE_BOOKING', req.user!.id, `Created booking ${booking.id} for service ${booking.serviceType}`, req.ip);

      res.status(201).json({
        status: 'success',
        data: { booking },
      });
    } catch (error) {
      // A refused booking is a patient who wanted the service: kept for the
      // lead desk, which calls them if they do not manage to book after all.
      onBookingFailed(req.user!.id, req.user!.role, req.body ?? {}, error);
      next(error);
    }
  }

  static async listBookings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      // A patient app that asks for a page gets one, capped. Builds that do not
      // ask get what they always did.
      if (req.user!.role === Role.PATIENT && req.query.page !== undefined) {
        const page = Math.max(1, Number.parseInt(String(req.query.page), 10) || 1);
        const limit = Math.min(50, Math.max(1, Number.parseInt(String(req.query.limit), 10) || 20));
        const result = await BookingsService.getPatientBookingsPage(req.user!.id, page, limit);
        res.status(200).json({ status: 'success', data: result });
        return;
      }

      const bookings = await BookingsService.getBookings(req.user!.id, req.user!.role);
      
      res.status(200).json({
        status: 'success',
        data: { bookings },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getNearbyBookings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const radiusKm = req.query.radiusKm ? Number(req.query.radiusKm) : 15;
      const data = await BookingsService.getNearbyBookings(req.user!.id, radiusKm);
      
      res.status(200).json({
        status: 'success',
        data,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const booking = await BookingsService.getBookingById(id, req.user!.id, req.user!.role);
      
      res.status(200).json({
        status: 'success',
        data: { booking },
      });
    } catch (error) {
      next(error);
    }
  }

  static async acceptBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const booking = await BookingsService.acceptBooking(req.user!.id, id);
      
      logAudit('ACCEPT_BOOKING', req.user!.id, `Staff accepted booking ${id}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: 'Booking accepted successfully',
        data: { booking },
      });
    } catch (error) {
      next(error);
    }
  }

  static async updateBookingStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { status, reason } = req.body;
      const booking = await BookingsService.updateStatus(req.user!.id, req.user!.role, id, status, reason);

      logAudit('UPDATE_BOOKING_STATUS', req.user!.id, `Updated booking ${id} status to ${status}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: `Booking status updated to ${status}`,
        data: { booking },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getRescheduleSlots(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await BookingsService.getRescheduleSlots(req.user!.id, req.user!.role, req.params.id, String(req.query.date));
      res.status(200).json({ status: 'success', message: 'Reschedule slots', data });
    } catch (error) {
      next(error);
    }
  }

  static async rescheduleBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      // Accept either field name so older/newer clients both work.
      const raw = req.body.scheduledAt ?? req.body.newScheduledAt;
      const newScheduledAt = new Date(raw);
      const booking = await BookingsService.rescheduleBooking(
        req.user!.id,
        req.user!.role,
        id,
        newScheduledAt
      );

      logAudit('RESCHEDULE_BOOKING', req.user!.id, `Rescheduled booking ${id} to ${newScheduledAt.toISOString()}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: 'Booking rescheduled',
        data: { booking },
      });
    } catch (error) {
      next(error);
    }
  }

  static async reassignBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const booking = await BookingsService.reassignBooking(req.user!.id, id, req.body?.reason);

      logAudit('REASSIGN_BOOKING', req.user!.id, `Reassigned booking ${id}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: 'Request broadcast to nearby professionals',
        data: { booking },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getBookingSessions(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const sessions = await BookingsService.getBookingSessions(req.user!.id, req.user!.role, id);
      
      res.status(200).json({
        status: 'success',
        data: { sessions },
      });
    } catch (error) {
      next(error);
    }
  }

  static async verifySessionOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { dayNumber, otp, note } = req.body;
      
      const session = await BookingsService.verifySessionOtp(req.user!.id, id, Number(dayNumber), otp, note);
      
      logAudit('VERIFY_SESSION_OTP', req.user!.id, `Verified OTP for booking ${id} day ${dayNumber}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: 'Attendance verified successfully',
        data: { session },
      });
    } catch (error) {
      next(error);
    }
  }

  // static async completePayment(req: Request, res: Response, next: NextFunction): Promise<void> {
  //   try {
  //     const { bookingId } = req.params;
  //     const { mode } = req.body;
  //     const booking = await BookingsService.completePayment(req.user!.id, bookingId || req.params.id, mode);
  //     logAudit('COMPLETE_PAYMENT', req.user!.id, `Payment completed for booking ${bookingId || req.params.id} via ${mode}`, req.ip);
  //     res.status(200).json({ status: 'success', message: 'Payment marked as complete', data: { booking } });
  //   } catch (error) { next(error); }
  // }

  // static async requestCloseOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  //   try {
  //     const { bookingId } = req.params;
  //     await BookingsService.requestCloseOtp(req.user!.id, bookingId || req.params.id);
  //     logAudit('REQUEST_CLOSE_OTP', req.user!.id, `Requested close OTP for booking ${bookingId || req.params.id}`, req.ip);
  //     res.status(200).json({ status: 'success', message: 'OTP sent successfully' });
  //   } catch (error) { next(error); }
  // }

  // static async closeBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
  //   try {
  //     const { bookingId } = req.params;
  //     const { otp } = req.body;
  //     const booking = await BookingsService.closeBooking(req.user!.id, bookingId || req.params.id, otp);
  //     logAudit('CLOSE_BOOKING', req.user!.id, `Closed booking ${bookingId || req.params.id} with OTP`, req.ip);
  //     res.status(200).json({ status: 'success', message: 'Booking closed successfully', data: { booking } });
  //   } catch (error) { next(error); }
  // }

  /**
   * What the provider recorded during the visit.
   *
   * Readable by the patient, the assigned provider, and admins — the record was
   * previously write-only from the partner app.
   */
  static async getVisitSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const summary = await VisitSummaryService.get(req.params.id, {
        id: (req.user as any)?.id,
        staffId: (req.user as any)?.staffId,
        role: (req.user as any)?.role,
      });
      res.status(200).json({ status: 'success', data: { summary } });
    } catch (error) {
      next(error);
    }
  }
}

