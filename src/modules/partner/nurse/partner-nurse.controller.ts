import { Request, Response, NextFunction } from 'express';
import { NursingRequestStatus } from '@prisma/client';
import { PartnerNurseService } from './partner-nurse.service';
import { BadRequestError } from '../../../utils/errors';
import { UploadsService } from '../../uploads/uploads.service';

function getStaffId(req: Request): string {
  const staffId = (req.user as any)?.staffId as string | undefined;
  if (!staffId) {
    throw new BadRequestError('No nurse profile is linked to this account');
  }
  return staffId;
}

export class PartnerNurseController {
  static async register(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await PartnerNurseService.registerNurse(req.body);
      res.status(201).json({ status: 'success', message: 'Nurse registered successfully', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async login(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await PartnerNurseService.loginNurse(req.body);
      res.status(200).json({ status: 'success', message: 'Login successful', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async getProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const profile = await PartnerNurseService.getProfile(getStaffId(req));
      res.status(200).json({ status: 'success', data: profile });
    } catch (error) {
      next(error);
    }
  }

  static async getToggleStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const status = await PartnerNurseService.getToggleStatus(getStaffId(req));
      res.status(200).json({ status: 'success', data: status });
    } catch (error) {
      next(error);
    }
  }

  static async toggleStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const status = await PartnerNurseService.toggleStatus(getStaffId(req), req.body);
      res.status(200).json({ status: 'success', message: 'Availability updated', data: status });
    } catch (error) {
      next(error);
    }
  }

  static async registerDeviceToken(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = (req.user as any)?.id as string;
      const { fcmToken, deviceType } = req.body;
      const token = await PartnerNurseService.registerDeviceToken(userId, fcmToken, deviceType);
      res.status(200).json({
        status: 'success',
        message: 'Device token registered successfully',
        data: token,
      });
    } catch (error) {
      next(error);
    }
  }

  static async updateLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const location = await PartnerNurseService.updateLocation(getStaffId(req), req.body);
      res.status(200).json({ status: 'success', message: 'Location updated', data: location });
    } catch (error) {
      next(error);
    }
  }

  static async getNearbyRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await PartnerNurseService.getNearbyRequests(getStaffId(req), {
        radiusKm: req.query.radiusKm ? Number(req.query.radiusKm) : undefined,
        latitude: req.query.latitude ? Number(req.query.latitude) : undefined,
        longitude: req.query.longitude ? Number(req.query.longitude) : undefined,
      });
      res.status(200).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async getAssignedRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const statusFilter = req.query.status as string | undefined;
      const page = req.query.page ? parseInt(req.query.page as string) : 1;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 10;
      const rawSort = String(req.query.sortBy ?? '').toLowerCase();
      const sortBy: 'time' | 'amount' | 'created' =
        rawSort === 'amount' || rawSort === 'created' ? rawSort : 'time';
      const rawOrder = String(req.query.order ?? req.query.sortOrder ?? '').toLowerCase();
      const order: 'asc' | 'desc' = rawOrder === 'desc' ? 'desc' : 'asc';
      const rawExpired = String(req.query.expired ?? '').toLowerCase();
      const expired: 'only' | 'exclude' | undefined =
        rawExpired === 'only' || rawExpired === 'exclude' ? rawExpired : undefined;
      const search = typeof req.query.search === 'string' ? req.query.search : undefined;

      const { requests, pagination } = await PartnerNurseService.getAssignedRequests(getStaffId(req), {
        statusFilter,
        page: Number.isFinite(page) && page > 0 ? page : 1,
        limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100) : 10,
        sortBy,
        order,
        expired,
        search,
      });
      res.status(200).json({ status: 'success', data: { requests, pagination } });
    } catch (error) {
      next(error);
    }
  }

  static async getAssignedRequestById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const request = await PartnerNurseService.getAssignedRequestById(getStaffId(req), req.params.requestId);
      res.status(200).json({ status: 'success', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  static async acceptRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const request = await PartnerNurseService.acceptRequest(getStaffId(req), req.params.requestId);
      res.status(200).json({ status: 'success', message: 'Request accepted', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  static async updateRequestStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const request = await PartnerNurseService.updateRequestStatus(
        getStaffId(req),
        req.params.requestId,
        req.body.status,
        {
          notes: req.body.notes,
          vitals: req.body.vitals,
          checklist: req.body.checklist,
        }
      );
      res.status(200).json({ status: 'success', message: 'Request status updated', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  static async calculatePayment(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await PartnerNurseService.calculatePayment(
        getStaffId(req),
        req.params.requestId,
        req.body
      );
      res.status(200).json({ status: 'success', success: true, data, message: 'Payment calculated successfully' });
    } catch (error) {
      next(error);
    }
  }

  static async paymentComplete(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const request = await PartnerNurseService.paymentComplete(
        getStaffId(req),
        req.params.requestId,
        req.body.paymentMode
      );
      res.status(200).json({ status: 'success', message: 'Payment marked as complete', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  static async requestOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await PartnerNurseService.requestOtp(getStaffId(req), req.params.requestId);
      res.status(200).json({ status: 'success', message: 'OTP sent successfully' });
    } catch (error) {
      next(error);
    }
  }

  static async closeBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const request = await PartnerNurseService.closeBooking(
        getStaffId(req),
        req.params.requestId,
        req.body.otp,
        req.body.summary ?? req.body.visitSummary
      );
      res.status(200).json({ status: 'success', message: 'Booking closed successfully', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  static async getAnalytics(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const analytics = await PartnerNurseService.getAnalytics(getStaffId(req));
      res.status(200).json({ status: 'success', data: { analytics } });
    } catch (error) {
      next(error);
    }
  }

  static async getTransactions(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const transactions = await PartnerNurseService.getTransactions(getStaffId(req));
      res.status(200).json({ status: 'success', data: { transactions } });
    } catch (error) {
      next(error);
    }
  }

  static async rescheduleBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.body.scheduledAt) {
        throw new BadRequestError('scheduledAt is required');
      }
      const request = await PartnerNurseService.rescheduleBooking(getStaffId(req), req.params.requestId, req.body.scheduledAt);
      res.status(200).json({ status: 'success', message: 'Booking rescheduled successfully', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  static async updateProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const profile = await PartnerNurseService.updateProfile(getStaffId(req), req.body);
      res.status(200).json({ status: 'success', message: 'Profile updated successfully', data: { profile } });
    } catch (error) {
      next(error);
    }
  }

  static async uploadFile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.file) {
        throw new BadRequestError('No file uploaded');
      }
      
      const key = await UploadsService.uploadFile(
        req.file.buffer,
        req.file.mimetype,
        req.file.originalname,
        'registrations/docs'
      );
      
      const fileUrl = `${req.protocol}://${req.get('host')}/api/v1/uploads/view?key=${encodeURIComponent(key)}`;
      
      res.status(201).json({ status: 'success', message: 'File uploaded successfully', data: { fileUrl } });
    } catch (error) {
      next(error);
    }
  }
}
