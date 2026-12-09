import { Request, Response } from 'express';
import { PartnerDoctorService } from './partner-doctor.service';
import { BookingStatus } from '@prisma/client';
import { sendSuccess, sendError } from '../../../utils/response.util';
import jwt from 'jsonwebtoken';
import { UploadsService } from '../../uploads/uploads.service';

export class PartnerDoctorController {

  static async register(req: Request, res: Response) {
    try {
      const result = await PartnerDoctorService.registerDoctor(req.body);
      sendSuccess(res, 'Registration successful. Waiting for admin approval.', result, 201);
    } catch (error: any) {
      sendError(res, error.code === 'P2002'
        ? 'This mobile number or email is already registered. Please sign in instead.'
        : error.message, error.code === 'P2002' ? 409 : (error.statusCode || 400));
    }
  }

  static async login(req: Request, res: Response) {
    try {
      const result = await PartnerDoctorService.loginDoctor(req.body);
      sendSuccess(res, 'Login successful', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async firebaseLogin(req: Request, res: Response) {
    try {
      const result = await PartnerDoctorService.firebaseLogin(req.body);
      sendSuccess(res, 'Login successful', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async resetPassword(req: Request, res: Response) {
    try {
      const result = await PartnerDoctorService.resetPassword(req.body);
      sendSuccess(res, 'Password reset successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async updateRegistrationDraft(req: Request, res: Response) {
    try {
      const userId = (req.user as any)?.id as string;
      // Older provider builds sent the final upload step without submit=true.
      const isSubmit = req.query.submit === 'true' ||
        (req.body.step === 3 && Array.isArray(req.body.documents));
      const result = await PartnerDoctorService.updateRegistrationDraft(userId, req.body, isSubmit);
      sendSuccess(res, isSubmit ? 'Registration submitted for review' : 'Draft saved successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getRegistrationStatus(req: Request, res: Response) {
    try {
      const userId = (req.user as any)?.id as string;
      const result = await PartnerDoctorService.getRegistrationStatus(userId);
      sendSuccess(res, 'Registration status fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getUserAccess(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getUserAccess(staffId);
      sendSuccess(res, 'User access fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getCurrentBookings(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getDoctorBookings(staffId, req.query);
      sendSuccess(res, 'Current bookings fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getHistoryBookings(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getBookingHistory(staffId, req.query);
      sendSuccess(res, 'Booking history fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getBookingDetails(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getBookingDetails(staffId, req.params.bookingId);
      sendSuccess(res, 'Booking details fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async approveBooking(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.updateBookingStatus(staffId, req.params.bookingId, BookingStatus.ACCEPTED);
      sendSuccess(res, 'Booking approved successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async rejectBooking(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.updateBookingStatus(staffId, req.params.bookingId, BookingStatus.CANCELLED);
      sendSuccess(res, 'Booking rejected successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async startBooking(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.startBooking(staffId, req.params.bookingId);
      sendSuccess(res, 'Booking started successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async reachedBooking(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.reachedBooking(staffId, req.params.bookingId, req.body);
      sendSuccess(res, 'Location reached marked successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async acceptedCall(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.logBookingTimeline(staffId, req.params.bookingId, 'CALL_ONGOING', req.body);
      sendSuccess(res, 'Call accepted marked successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async checkupComplete(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.checkupComplete(staffId, req.params.bookingId, req.body);
      sendSuccess(res, 'Checkup completed marked successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async requestCloseOtp(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.requestBookingCloseOtp(staffId, req.params.bookingId);
      sendSuccess(res, 'OTP for closing booking sent successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async closeBooking(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.closeBooking(staffId, req.params.bookingId, req.body.otp);
      sendSuccess(res, 'Booking closed successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getBookingStatus(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getBookingStatus(staffId, req.params.bookingId);
      sendSuccess(res, 'Booking status fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getBookingSummary(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getBookingSummary(staffId, req.params.bookingId);
      sendSuccess(res, 'Booking summary fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getOngoingBooking(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getOngoingBooking(staffId);
      sendSuccess(res, 'Ongoing booking fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }
  static async getUserBookings(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getUserBookings(staffId, req.params.userId);
      sendSuccess(res, 'User bookings fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }



  static async submitConsultation(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const isSubmit = req.query.submit === 'true';
      const result = await PartnerDoctorService.submitConsultation(staffId, req.params.bookingId, req.body, isSubmit);
      sendSuccess(res, isSubmit ? 'Consultation summary submitted successfully' : 'Consultation summary draft saved', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getConsultationDraft(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getConsultationDraft(staffId, req.params.bookingId);
      sendSuccess(res, 'Consultation draft fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  // Wallet
  static async getWallet(req: Request, res: Response) {
    try {
      const userId = req.user?.id as string;
      const result = await PartnerDoctorService.getWalletDetails(userId);
      sendSuccess(res, 'Wallet details retrieved successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getWalletTransactions(req: Request, res: Response) {
    try {
      const userId = req.user?.id as string;
      const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 20;

      const result = await PartnerDoctorService.getWalletTransactions(userId, page, limit);
      sendSuccess(res, 'Wallet transactions retrieved successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async withdrawWallet(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.withdrawWallet(staffId, req.body.amount);
      sendSuccess(res, 'Withdrawal request submitted successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  // Availability
  static async getAvailability(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getAvailability(staffId);
      sendSuccess(res, 'Availability fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async addAvailability(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.addAvailability(staffId, req.body);
      sendSuccess(res, 'Availability slot added successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async deleteAvailability(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.deleteAvailability(staffId, req.params.id);
      sendSuccess(res, 'Availability slot deleted successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  // Profile 
  static async getProfile(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getProfile(staffId);
      sendSuccess(res, 'Profile fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async editPublicProfile(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.editPublicProfile(staffId, req.body);
      sendSuccess(res, 'Public profile updated successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async editPrivateProfile(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.editPrivateProfile(staffId, req.body);
      sendSuccess(res, 'Private profile edit request submitted', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async editProfileSettings(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.editProfileSettings(staffId, req.body);
      sendSuccess(res, 'Profile settings updated successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getToggleStatus(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getToggleStatus(staffId);
      sendSuccess(res, 'Toggle status fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async toggleStatus(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.toggleStatus(staffId, req.body);
      sendSuccess(res, 'Status toggled successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getReviews(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getReviews(staffId, req.query);
      sendSuccess(res, 'Reviews fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  // Chat Ecosystem 
  static async initiateChat(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const { patientId, referenceBookingId } = req.body;
      const result = await PartnerDoctorService.initiateChat(staffId, patientId, referenceBookingId);
      sendSuccess(res, 'Chat initiated successfully', result);
    } catch (error: any) {
      sendError(res, error.message, error.statusCode ?? 400);
    }
  }

  static async getInbox(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getInbox(staffId, req.query);
      sendSuccess(res, 'Inbox fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, error.statusCode ?? 400);
    }
  }

  static async getChatAccess(req: Request, res: Response) {
    try { sendSuccess(res,'Chat access checked',await PartnerDoctorService.getChatAccess((req.user as any).staffId,req.params.roomId)); }
    catch(error:any) { sendError(res,error.message,error.statusCode??400); }
  }

  static async getChatMessages(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getChatMessages(staffId, req.params.roomId, req.query);
      sendSuccess(res, 'Chat messages fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, error.statusCode ?? 400);
    }
  }

  static async sendMessage(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.sendMessage(staffId, req.params.roomId, req.body);
      sendSuccess(res, 'Message sent successfully', result, 201);
    } catch (error: any) {
      sendError(res, error.message, error.statusCode ?? 400);
    }
  }

  static async markMessageAsSeen(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.markMessageAsSeen(staffId, req.params.roomId, req.params.messageId);
      sendSuccess(res, 'Message marked as seen', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async getChatUserDetails(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.getChatUserDetails(staffId, req.params.patientId);
      sendSuccess(res, 'Chat user details fetched successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async deleteMessage(req: Request, res: Response) {
    try {
      const staffId = (req.user as any)?.staffId as string;
      const result = await PartnerDoctorService.deleteMessage(staffId, req.params.messageId);
      sendSuccess(res, 'Message deleted successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  static async uploadFile(req: Request, res: Response) {
    try {
      if (!req.file) {
        throw new Error('No file uploaded');
      }
      
      const key = await UploadsService.uploadFile(
        req.file.buffer,
        req.file.mimetype,
        req.file.originalname,
        'registrations/docs'
      );
      
      const fileUrl = `${req.protocol}://${req.get('host')}/api/v1/uploads/view?key=${encodeURIComponent(key)}`;
      
      sendSuccess(res, 'File uploaded successfully', { fileUrl }, 201);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  // Device Token Registration
  static async registerDeviceToken(req: Request, res: Response) {
    try {
      const userId = (req.user as any)?.id as string; // userId is in the user context
      const { fcmToken, deviceType } = req.body;
      const result = await PartnerDoctorService.registerDeviceToken(userId, fcmToken, deviceType);
      sendSuccess(res, 'Device token registered successfully', result);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }
}
