import { Request, Response, NextFunction } from 'express';
import { DoctorService } from './doctor.service';
import { matchDoctorForSlot } from './doctor-slots.service';
import { logAudit } from '../../utils/logger';

export class DoctorController {
  static async getSpecialities(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await DoctorService.getSpecialities();
      res.status(200).json({ status: 'success', message: 'Specialities retrieved successfully', data: { specialities: data } });
    } catch (error) {
      next(error);
    }
  }

  /** Landing-page content for one speciality, by id or name. */
  static async getSpecialityDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const speciality = await DoctorService.getSpecialityDetail(req.params.idOrName);
      res.status(200).json({ status: 'success', data: { speciality } });
    } catch (error) {
      next(error);
    }
  }

  static async getSymptoms(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await DoctorService.getSymptoms();
      res.status(200).json({ status: 'success', message: 'Symptoms retrieved successfully', data: { symptoms: data } });
    } catch (error) {
      next(error);
    }
  }

  static async updateSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.id;
      const data = await DoctorService.updateSettings(userId, req.body);
      logAudit('UPDATE_DOCTOR_SETTINGS', userId, `Updated doctor settings`, req.ip);
      res.status(200).json({ status: 'success', message: 'Doctor settings updated successfully', data: { profile: data } });
    } catch (error) {
      next(error);
    }
  }

  static async findMatches(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const matches = await DoctorService.findMatches(req.body);
      res.status(200).json({ status: 'success', message: 'Doctors matched successfully', data: { doctors: matches } });
    } catch (error) {
      next(error);
    }
  }

  /** Slot-aware match for a scheduled consultation: book / pick another slot / pick another doctor. */
  static async matchForSlot(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await matchDoctorForSlot(req.body);
      res.status(200).json({ status: 'success', message: 'Doctor match checked', data });
    } catch (error) {
      next(error);
    }
  }

  static async createBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.id;
      const booking = await DoctorService.createBooking(userId, req.body);
      logAudit('CREATE_DOCTOR_BOOKING', userId, `Created doctor booking ${booking.id}`, req.ip);
      res.status(201).json({ status: 'success', message: 'Doctor booking created successfully', data: { booking } });
    } catch (error) {
      next(error);
    }
  }

  static async getDoctors(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const doctors = await DoctorService.getDoctors(req.query);
      res.status(200).json({ status: 'success', message: 'Doctors retrieved successfully', data: doctors });
    } catch (error) {
      next(error);
    }
  }

  static async getDoctorDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const doctor = await DoctorService.getDoctorDetails(req.params.doctorId);
      res.status(200).json({ status: 'success', message: 'Doctor details retrieved successfully', data: { doctor } });
    } catch (error) {
      next(error);
    }
  }

  static async getDoctorSlots(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const date = req.query.date as string;
      const slots = await DoctorService.getDoctorSlots(req.params.doctorId, date);
      res.status(200).json({ status: 'success', message: 'Doctor slots retrieved successfully', data: { slots } });
    } catch (error) {
      next(error);
    }
  }

  static async getPatientBookings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.id;
      const bookings = await DoctorService.getPatientBookings(userId, req.query);
      res.status(200).json({ status: 'success', message: 'Patient bookings retrieved successfully', data: { bookings } });
    } catch (error) {
      next(error);
    }
  }

  static async getBookingDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.id;
      const role = req.user!.role;
      const booking = await DoctorService.getBookingDetails(req.params.bookingId, userId, role);
      res.status(200).json({ status: 'success', message: 'Booking details retrieved successfully', data: { booking } });
    } catch (error) {
      next(error);
    }
  }

  static async cancelBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.id;
      const role = req.user!.role;
      const booking = await DoctorService.cancelBooking(req.params.bookingId, userId, role, req.body.reason);
      logAudit('CANCEL_DOCTOR_BOOKING', userId, `Cancelled doctor booking ${req.params.bookingId}`, req.ip);
      res.status(200).json({ status: 'success', message: 'Booking cancelled successfully', data: { booking } });
    } catch (error) {
      next(error);
    }
  }

  static async rescheduleBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.id;
      const booking = await DoctorService.rescheduleBooking(req.params.bookingId, userId, req.body.newScheduledAt);
      logAudit('RESCHEDULE_DOCTOR_BOOKING', userId, `Rescheduled doctor booking ${req.params.bookingId}`, req.ip);
      res.status(200).json({ status: 'success', message: 'Booking rescheduled successfully', data: { booking } });
    } catch (error) {
      next(error);
    }
  }
}
