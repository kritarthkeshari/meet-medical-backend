import { doctorFeeRequestSchema, getDoctorFees, requestDoctorFees } from '../../doctor/doctor-fee.service';
import { z } from 'zod';
import { Router, Request, Response, NextFunction } from 'express';
import { PartnerDoctorController } from './partner-doctor.controller';
import validate from '../../../middleware/validate.middleware';
import { authenticate, restrictTo } from '../../../middleware/auth.middleware';
import { upload } from '../../../middleware/upload.middleware';
import { Role } from '@prisma/client';
import { BadRequestError } from '../../../utils/errors';
import {
  registerDoctorSchema,
  draftRegistrationSchema,
  forgotPasswordSchema,
  verifyForgotPasswordOtpSchema,
  resetPasswordSchema,
  loginDoctorSchema,
  firebaseLoginSchema,
  getBookingsSchema,
  updateBookingStatusSchema,
  submitConsultationSchema,
  editPublicProfileSchema,
  editProfileSettingsSchema,
  availabilitySchema,
  withdrawSchema,
  startBookingSchema,
  reachedBookingSchema,
  closeBookingOtpSchema,
  closeBookingSchema,
  initiateChatSchema,
  getInboxSchema,
  deleteMessageSchema,
  editPrivateProfileSchema,
  registerDeviceTokenSchema,
  sendMessageSchema,
  markMessageSeenSchema,
  toggleStatusSchema,
} from './partner-doctor.schema';

const router = Router();

// Authentication & Registration
router.post('/auth/register', validate(registerDoctorSchema), PartnerDoctorController.register);
router.post('/auth/login', validate(loginDoctorSchema), PartnerDoctorController.login);
router.post('/auth/firebase-login', validate(firebaseLoginSchema), PartnerDoctorController.firebaseLogin);
router.post('/auth/reset-password-firebase', validate(resetPasswordSchema), PartnerDoctorController.resetPassword);

router.post('/upload', (req: Request, res: Response, next: NextFunction) => {
  const uploadSingle = upload.single('file');
  uploadSingle(req, res, (err) => {
    if (err) {
      console.error('Upload error:', err);
      const errorMessage = err instanceof Error ? err.message : (err.message || (typeof err === 'string' ? err : JSON.stringify(err)));
      return next(new BadRequestError(`Upload failed: ${errorMessage}`));
    }
    next();
  });
}, PartnerDoctorController.uploadFile);

router.use(authenticate);

// Device Token Registration
router.post('/device-token', validate(registerDeviceTokenSchema), PartnerDoctorController.registerDeviceToken);

router.use(restrictTo(Role.STAFF));

router.get('/profile/fees', async (req, res, next) => {
  try { res.json({ status: 'success', data: await getDoctorFees((req.user as any).staffId) }); }
  catch (e) { next(e); }
});
router.post('/profile/fees/requests', validate(z.object({ body: doctorFeeRequestSchema })), async (req, res, next) => {
  try { res.status(201).json({ status: 'success', data: await requestDoctorFees((req.user as any).staffId, req.body) }); }
  catch (e) { next(e); }
});

// Registration Draft
router.put('/register', validate(draftRegistrationSchema), PartnerDoctorController.updateRegistrationDraft);
router.get('/register', PartnerDoctorController.getRegistrationStatus);

// User Access
router.get('/access', PartnerDoctorController.getUserAccess);

// Bookings
router.get('/bookings/current', validate(getBookingsSchema), PartnerDoctorController.getCurrentBookings);
router.get('/bookings/history', validate(getBookingsSchema), PartnerDoctorController.getHistoryBookings);
router.get('/bookings/ongoing', PartnerDoctorController.getOngoingBooking);
router.get('/bookings/user/:userId', PartnerDoctorController.getUserBookings);
router.get('/bookings/:bookingId', PartnerDoctorController.getBookingDetails);
router.get('/bookings/:bookingId/status', PartnerDoctorController.getBookingStatus);
router.get('/bookings/:bookingId/summary', PartnerDoctorController.getBookingSummary);

router.patch('/bookings/:bookingId/approve', validate(updateBookingStatusSchema), PartnerDoctorController.approveBooking);
router.patch('/bookings/:bookingId/reject', validate(updateBookingStatusSchema), PartnerDoctorController.rejectBooking);

// Booking Lifecycle
router.post('/bookings/:bookingId/start', validate(startBookingSchema), PartnerDoctorController.startBooking);
router.post('/bookings/:bookingId/reached', validate(reachedBookingSchema), PartnerDoctorController.reachedBooking);
router.post('/bookings/:bookingId/acceptedCall', validate(startBookingSchema), PartnerDoctorController.acceptedCall);
router.post('/bookings/:bookingId/checkup-complete', validate(reachedBookingSchema), PartnerDoctorController.checkupComplete);
router.post('/bookings/:bookingId/close/request-otp', validate(closeBookingOtpSchema), PartnerDoctorController.requestCloseOtp);
router.post('/bookings/:bookingId/close', validate(closeBookingSchema), PartnerDoctorController.closeBooking);

// Consultation
router.get('/bookings/:bookingId/consultation', PartnerDoctorController.getConsultationDraft);
router.post('/bookings/:bookingId/consultation', validate(submitConsultationSchema), PartnerDoctorController.submitConsultation);

// Wallet
router.get('/wallet', PartnerDoctorController.getWallet);
router.get('/wallet/transactions', PartnerDoctorController.getWalletTransactions);
router.post('/wallet/withdraw', validate(withdrawSchema), PartnerDoctorController.withdrawWallet);

// Availability
router.get('/availability', PartnerDoctorController.getAvailability);
router.post('/availability', validate(availabilitySchema), PartnerDoctorController.addAvailability);
router.delete('/availability/:id', PartnerDoctorController.deleteAvailability);

// Profile
router.get('/profile', PartnerDoctorController.getProfile);
router.patch('/profile/public', validate(editPublicProfileSchema), PartnerDoctorController.editPublicProfile);
router.patch('/profile/private', validate(editPrivateProfileSchema), PartnerDoctorController.editPrivateProfile);
router.patch('/profile/settings', validate(editProfileSettingsSchema), PartnerDoctorController.editProfileSettings);
router.get('/profile/toggle-status', PartnerDoctorController.getToggleStatus);
router.patch('/profile/toggle-status', validate(toggleStatusSchema), PartnerDoctorController.toggleStatus);

// Reviews
router.get('/reviews', PartnerDoctorController.getReviews);

// Chat Ecosystem
router.post('/chat/initiate', validate(initiateChatSchema), PartnerDoctorController.initiateChat);
router.get('/chat/inbox', validate(getInboxSchema), PartnerDoctorController.getInbox);
router.get('/chat/user/:patientId', PartnerDoctorController.getChatUserDetails);
router.get('/chat/:roomId/access', PartnerDoctorController.getChatAccess);
router.get('/chat/:roomId/messages', PartnerDoctorController.getChatMessages);
router.post('/chat/:roomId/messages', validate(sendMessageSchema), PartnerDoctorController.sendMessage);
router.patch('/chat/:roomId/messages/:messageId/seen', validate(markMessageSeenSchema), PartnerDoctorController.markMessageAsSeen);
router.delete('/chat/messages/:messageId', validate(deleteMessageSchema), PartnerDoctorController.deleteMessage);

export default router;
