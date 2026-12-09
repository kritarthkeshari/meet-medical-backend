import { Router, Request, Response, NextFunction } from 'express';
import { PartnerNurseController } from './partner-nurse.controller';
import { PartnerDoctorController } from '../doctor/partner-doctor.controller';
import {
  initiateChatSchema,
  getInboxSchema,
  sendMessageSchema,
  markMessageSeenSchema,
  deleteMessageSchema,
} from '../doctor/partner-doctor.schema';
import { authenticate, restrictTo } from '../../../middleware/auth.middleware';
import validate from '../../../middleware/validate.middleware';
import { upload } from '../../../middleware/upload.middleware';
import { BadRequestError } from '../../../utils/errors';
import { Role } from '@prisma/client';
import {
  registerNurseSchema,
  loginNurseSchema,
  toggleStatusSchema,
  registerDeviceTokenSchema,
  updateLocationSchema,
  nearbyRequestsSchema,
  acceptRequestSchema,
  updateRequestStatusSchema,
  paymentCompleteSchema,
  requestOtpSchema,
  closeBookingSchema,
  calculatePaymentSchema,
} from './partner-nurse.schema';

const router = Router();

// Authentication (public)
router.post('/auth/register', validate(registerNurseSchema), PartnerNurseController.register);
router.post('/auth/login', validate(loginNurseSchema), PartnerNurseController.login);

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
}, PartnerNurseController.uploadFile);

// Everything below requires an authenticated STAFF (nurse) user.
router.use(authenticate);
router.use(restrictTo(Role.STAFF));

// Profile & availability
router.get('/profile', PartnerNurseController.getProfile);
router.get('/profile/toggle-status', PartnerNurseController.getToggleStatus);
router.patch('/profile/toggle-status', validate(toggleStatusSchema), PartnerNurseController.toggleStatus);

// FCM device token for push notifications (new nearby request, etc.)
router.post('/device-token', validate(registerDeviceTokenSchema), PartnerNurseController.registerDeviceToken);

// Live location update (call repeatedly while online for tracking)
router.patch('/location', validate(updateLocationSchema), PartnerNurseController.updateLocation);

// Nearby unassigned requests (proximity dispatch)
router.get('/requests/nearby', validate(nearbyRequestsSchema), PartnerNurseController.getNearbyRequests);

// Requests assigned to this nurse
router.get('/requests', PartnerNurseController.getAssignedRequests);
router.get('/requests/:requestId', PartnerNurseController.getAssignedRequestById);

// Claim a nearby request
router.post('/requests/:requestId/accept', validate(acceptRequestSchema), PartnerNurseController.acceptRequest);

// Advance status of an assigned request
router.patch('/requests/:requestId/status', validate(updateRequestStatusSchema), PartnerNurseController.updateRequestStatus);

// Calculate Payment
router.post('/requests/:requestId/payment', validate(calculatePaymentSchema), PartnerNurseController.calculatePayment);

// Mark Payment as Complete
router.post('/requests/:requestId/payment/complete', validate(paymentCompleteSchema), PartnerNurseController.paymentComplete);

// Request Close OTP
router.post('/requests/:requestId/close/request-otp', validate(requestOtpSchema), PartnerNurseController.requestOtp);

// Verify OTP and Close Booking
router.post('/requests/:requestId/close', validate(closeBookingSchema), PartnerNurseController.closeBooking);

// Analytics
router.get('/analytics', PartnerNurseController.getAnalytics);

// Transactions
router.get('/transactions', PartnerNurseController.getTransactions);

// Reschedule
router.post('/requests/:requestId/reschedule', PartnerNurseController.rescheduleBooking);

// Update Profile (used for multi-step registration draft)
router.patch('/auth/register', PartnerNurseController.updateProfile);
// Also alias to /profile for consistency
router.patch('/profile', PartnerNurseController.updateProfile);

// Chat ecosystem — same handlers the doctor partner uses. Chat rooms are keyed
// on `staffProfileId`, not staff type, so these are shared rather than
// duplicated; `getInbox` already resolves booking context per staff type.
router.post('/chat/initiate', validate(initiateChatSchema), PartnerDoctorController.initiateChat);
router.get('/chat/inbox', validate(getInboxSchema), PartnerDoctorController.getInbox);
router.get('/chat/user/:patientId', PartnerDoctorController.getChatUserDetails);
router.get('/chat/:roomId/access', PartnerDoctorController.getChatAccess);
router.get('/chat/:roomId/messages', PartnerDoctorController.getChatMessages);
router.post('/chat/:roomId/messages', validate(sendMessageSchema), PartnerDoctorController.sendMessage);
router.patch('/chat/:roomId/messages/:messageId/seen', validate(markMessageSeenSchema), PartnerDoctorController.markMessageAsSeen);
router.delete('/chat/messages/:messageId', validate(deleteMessageSchema), PartnerDoctorController.deleteMessage);

export default router;
