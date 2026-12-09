import { closeBookingSchema } from '../nurse/partner-nurse.schema';
import { Router } from 'express';
import { authenticate, restrictTo } from '../../../middleware/auth.middleware';
import { Role } from '@prisma/client';
import { PartnerNurseController } from '../nurse/partner-nurse.controller';
import validate from '../../../middleware/validate.middleware';
import { PartnerDoctorController } from '../doctor/partner-doctor.controller';
import {
  initiateChatSchema,
  getInboxSchema,
  sendMessageSchema,
  markMessageSeenSchema,
  deleteMessageSchema,
} from '../doctor/partner-doctor.schema';
import { upload } from '../../../middleware/upload.middleware';
import { BadRequestError } from '../../../utils/errors';
import { Request, Response, NextFunction } from 'express';

const router = Router();

router.use(authenticate);
router.use(restrictTo(Role.STAFF));

// Profile & availability
router.get('/profile', PartnerNurseController.getProfile);
router.patch('/profile', PartnerNurseController.updateProfile);
router.put('/profile', PartnerNurseController.updateProfile);
router.patch('/auth/register', PartnerNurseController.updateProfile);
router.get('/profile/toggle-status', PartnerNurseController.getToggleStatus);
router.put('/profile/toggle-status', PartnerNurseController.toggleStatus); // Frontend uses PUT
router.patch('/profile/toggle-status', PartnerNurseController.toggleStatus); // Also support PATCH
router.post('/location', PartnerNurseController.updateLocation); // Frontend uses POST
router.patch('/location', PartnerNurseController.updateLocation); // Also support PATCH

// FCM device token.
router.post('/device-token', PartnerNurseController.registerDeviceToken);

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

// Requests (Unified using PartnerNurseController)
router.get('/requests/nearby', PartnerNurseController.getNearbyRequests);
router.get('/requests', PartnerNurseController.getAssignedRequests);
router.get('/requests/:requestId', PartnerNurseController.getAssignedRequestById);
router.post('/requests/:requestId/accept', PartnerNurseController.acceptRequest);
router.patch('/requests/:requestId/status', PartnerNurseController.updateRequestStatus);
router.post('/requests/:requestId/payment', PartnerNurseController.calculatePayment);
router.post('/requests/:requestId/payment/complete', PartnerNurseController.paymentComplete);
router.post('/requests/:requestId/close/request-otp', PartnerNurseController.requestOtp);
router.post('/requests/:requestId/close', validate(closeBookingSchema), PartnerNurseController.closeBooking);
router.post('/requests/:requestId/reschedule', PartnerNurseController.rescheduleBooking);

// Analytics & Transactions
router.get('/analytics', PartnerNurseController.getAnalytics);
router.get('/transactions', PartnerNurseController.getTransactions);

// Chat ecosystem - same handlers the doctor partner uses. Chat rooms are keyed
// on staffProfileId, not staff type, so these are shared rather than
// duplicated; getInbox already resolves booking context per staff type.
router.post('/chat/initiate', validate(initiateChatSchema), PartnerDoctorController.initiateChat);
router.get('/chat/inbox', validate(getInboxSchema), PartnerDoctorController.getInbox);
router.get('/chat/user/:patientId', PartnerDoctorController.getChatUserDetails);
router.get('/chat/:roomId/access', PartnerDoctorController.getChatAccess);
router.get('/chat/:roomId/messages', PartnerDoctorController.getChatMessages);
router.post('/chat/:roomId/messages', validate(sendMessageSchema), PartnerDoctorController.sendMessage);
router.patch('/chat/:roomId/messages/:messageId/seen', validate(markMessageSeenSchema), PartnerDoctorController.markMessageAsSeen);
router.delete('/chat/messages/:messageId', validate(deleteMessageSchema), PartnerDoctorController.deleteMessage);

export default router;
