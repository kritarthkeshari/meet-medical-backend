import { Router } from 'express';
import { authenticate, restrictTo } from '../../../middleware/auth.middleware';
import { Role } from '@prisma/client';
import { PartnerNurseController } from '../nurse/partner-nurse.controller';

const router = Router();

router.use(authenticate);
router.use(restrictTo(Role.STAFF));

// Profile & availability
router.get('/profile', PartnerNurseController.getProfile);
router.get('/profile/toggle-status', PartnerNurseController.getToggleStatus);
router.put('/profile/toggle-status', PartnerNurseController.toggleStatus); // Frontend uses PUT
router.post('/location', PartnerNurseController.updateLocation); // Frontend uses POST

// Requests (Unified using PartnerNurseController)
router.get('/requests/nearby', PartnerNurseController.getNearbyRequests);
router.get('/requests', PartnerNurseController.getAssignedRequests);
router.get('/requests/:requestId', PartnerNurseController.getAssignedRequestById);
router.post('/requests/:requestId/accept', PartnerNurseController.acceptRequest);
router.patch('/requests/:requestId/status', PartnerNurseController.updateRequestStatus);
router.post('/requests/:requestId/payment/complete', PartnerNurseController.paymentComplete);
router.post('/requests/:requestId/close/request-otp', PartnerNurseController.requestOtp);
router.post('/requests/:requestId/close', PartnerNurseController.closeBooking);

export default router;
