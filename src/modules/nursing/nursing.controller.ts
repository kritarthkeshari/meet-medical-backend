import { Request, Response, NextFunction } from 'express';
import { NursingService } from './nursing.service';
import { NursingRequestStatus } from '@prisma/client';
import { listDurationDiscounts, resolveDurationDiscount } from '../../utils/duration-discount.util';

export class NursingController {
  /// The long-stay discount that would apply to a booking of `days` days.
  ///
  /// Public so the app can show the saving in its own price breakdown. The
  /// booking total is still recalculated server-side on create — this endpoint
  /// only tells the patient what to expect, it never sets the price.
  static async getDurationDiscount(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const days = Number(req.query.days);
      // Long-stay rules belong to the service, so without one there is nothing
      // to look up: older apps that ask by service type get no discount rather
      // than one meant for a different service.
      const serviceId = (req.query.serviceId as string | undefined) || null;
      const discount = await resolveDurationDiscount(serviceId, Number.isFinite(days) ? days : 0);
      const rules = serviceId ? await listDurationDiscounts(serviceId) : [];
      res.status(200).json({ status: 'success', data: { discount, rules } });
    } catch (error) {
      next(error);
    }
  }

  // Services & Care Plans
  static async getServices(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const lat = req.query.lat !== undefined ? Number(req.query.lat) : NaN;
      const lng = req.query.lng !== undefined ? Number(req.query.lng) : NaN;
      const point =
        Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined;

      const services = await NursingService.getServices(point);
      res.status(200).json({ status: 'success', data: { services } });
    } catch (error) {
      next(error);
    }
  }

  static async getServiceDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const lat = req.query.lat !== undefined ? Number(req.query.lat) : NaN;
      const lng = req.query.lng !== undefined ? Number(req.query.lng) : NaN;
      const service = await NursingService.getServiceDetails(req.params.serviceId, {
        point: Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined,
        locationId: typeof req.query.locationId === 'string' ? req.query.locationId : undefined,
      });
      res.status(200).json({ status: 'success', data: { service } });
    } catch (error) {
      next(error);
    }
  }

  /** Bookable times for one service, for the app's date and slot picker. */
  static async getServiceSlots(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const days = req.query.days !== undefined ? Number(req.query.days) : 14;
      const slots = await NursingService.getServiceSlots(
        req.params.serviceId,
        typeof req.query.date === 'string' ? req.query.date : undefined,
        Number.isFinite(days) ? Math.min(60, Math.max(1, days)) : 14,
        typeof req.query.serviceType === 'string' ? req.query.serviceType : undefined,
      );
      res.status(200).json({ status: 'success', data: slots });
    } catch (error) {
      next(error);
    }
  }

  static async getCarePlans(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      // Where the patient is, so packages are listed at that area's price —
      // the same resolution the service page and the booking use.
      const lat = req.query.lat !== undefined ? Number(req.query.lat) : NaN;
      const lng = req.query.lng !== undefined ? Number(req.query.lng) : NaN;
      const filters = {
        serviceId: req.query.serviceId as string,
        duration: req.query.duration ? parseInt(req.query.duration as string, 10) : undefined,
        maxPrice: req.query.maxPrice ? parseFloat(req.query.maxPrice as string) : undefined,
        point: Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined,
        locationId: typeof req.query.locationId === 'string' ? req.query.locationId : undefined,
      };
      const plans = await NursingService.getCarePlans(filters);
      res.status(200).json({ status: 'success', data: { carePlans: plans } });
    } catch (error) {
      next(error);
    }
  }

  static async getCarePlanDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const plan = await NursingService.getCarePlanDetails(req.params.planId);
      res.status(200).json({ status: 'success', data: { plan } });
    } catch (error) {
      next(error);
    }
  }

  // Requests 
  static async createRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      // patientProfile id for relational integrity since auth middleware provides user ID
      const patientId = await NursingService.getPatientProfileId(req.user!.id);
      if (!patientId) {
         res.status(403).json({ status: 'error', message: 'No patient profile found for this user.' });
         return;
      }

      const request = await NursingService.createRequest(patientId, req.body);
      res.status(201).json({ status: 'success', message: 'Nursing request created successfully', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  static async getPatientRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = await NursingService.getPatientProfileId(req.user!.id);
      if (!patientId) {
         res.status(403).json({ status: 'error', message: 'No patient profile found' });
         return;
      }
      const statusFilter = req.query.status as NursingRequestStatus | undefined;
      const requests = await NursingService.getPatientRequests(patientId, statusFilter);
      res.status(200).json({ status: 'success', data: { requests } });
    } catch (error) {
      next(error);
    }
  }

  static async getStaffRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const staffId = await NursingService.getStaffProfileId(req.user!.id);
      const statusFilter = req.query.status as NursingRequestStatus | undefined;
      const requests = await NursingService.getStaffRequests(staffId, statusFilter);
      res.status(200).json({ status: 'success', data: { requests } });
    } catch (error) {
      next(error);
    }
  }

  static async getRequestDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = req.user?.role === 'PATIENT' ? await NursingService.getPatientProfileId(req.user.id) : undefined;
      const request = await NursingService.getRequestDetails(req.params.requestId, patientId);
      res.status(200).json({ status: 'success', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  static async cancelRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = await NursingService.getPatientProfileId(req.user!.id);
      const request = await NursingService.cancelRequest(req.params.requestId, patientId, req.body.reason);
      res.status(200).json({ status: 'success', message: 'Request cancelled successfully', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  static async rescheduleRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = await NursingService.getPatientProfileId(req.user!.id);
      const request = await NursingService.rescheduleRequest(req.params.requestId, patientId, new Date(req.body.newScheduledAt));
      res.status(200).json({ status: 'success', message: 'Request rescheduled successfully', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  static async updateRequestStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const staffId = await NursingService.getStaffProfileId(req.user!.id);
      const status = req.body.status as NursingRequestStatus;
      const request = await NursingService.updateRequestStatus(req.params.requestId, staffId, status);
      res.status(200).json({ status: 'success', message: 'Request status updated', data: { request } });
    } catch (error) {
      next(error);
    }
  }

  // Reports 
  static async uploadReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = await NursingService.getPatientProfileId(req.user!.id);
      if (!req.file) {
        res.status(400).json({ status: 'error', message: 'No file uploaded' });
        return;
      }

      const report = await NursingService.uploadReport(
        req.params.requestId,
        patientId,
        req.file.buffer,
        req.file.mimetype,
        req.file.originalname,
        req.body.description
      );
      res.status(201).json({ status: 'success', message: 'Report uploaded successfully', data: { report } });
    } catch (error) {
      next(error);
    }
  }

  static async getReports(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = await NursingService.getPatientProfileId(req.user!.id);
      const reports = await NursingService.getReports(req.params.requestId, patientId);
      res.status(200).json({ status: 'success', data: { reports } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = await NursingService.getPatientProfileId(req.user!.id);
      await NursingService.deleteReport(req.params.requestId, patientId, req.params.reportId);
      res.status(200).json({ status: 'success', message: 'Report deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  // Tracking & Nurse 
  static async getRequestStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = req.user?.role === 'PATIENT' ? await NursingService.getPatientProfileId(req.user.id) : undefined;
      const request = await NursingService.getRequestDetails(req.params.requestId, patientId);
      res.status(200).json({ status: 'success', data: { status: request.status } });
    } catch (error) {
      next(error);
    }
  }

  static async getRequestTimeline(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = await NursingService.getPatientProfileId(req.user!.id);
      const timeline = await NursingService.getRequestTimeline(req.params.requestId, patientId);
      res.status(200).json({ status: 'success', data: { timeline } });
    } catch (error) {
      next(error);
    }
  }

  static async getAssignedNurse(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = req.user?.role === 'PATIENT' ? await NursingService.getPatientProfileId(req.user.id) : undefined;
      const request = await NursingService.getRequestDetails(req.params.requestId, patientId);
      
      if (!request.nurse) {
        res.status(404).json({ status: 'error', message: 'No nurse has been assigned to this request yet' });
        return;
      }
      
      res.status(200).json({ status: 'success', data: { nurse: request.nurse } });
    } catch (error) {
      next(error);
    }
  }

  static async submitReview(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const patientId = await NursingService.getPatientProfileId(req.user!.id);
      const review = await NursingService.submitReview(
        req.params.requestId,
        patientId,
        req.body.rating,
        req.body.comment,
        req.body.providerRating
      );
      res.status(201).json({ status: 'success', message: 'Review submitted successfully', data: { review } });
    } catch (error) {
      next(error);
    }
  }
}
