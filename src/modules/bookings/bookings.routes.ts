import { Router } from 'express';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import {
  createBookingSchema,
  updateBookingStatusSchema,
  rescheduleBookingSchema,
  reassignBookingSchema,
  rescheduleSlotsSchema,
} from './bookings.schema';
import { Role } from '@prisma/client';

const router = Router();
import { BookingsController } from './bookings.controller';
import { BookingsService } from './bookings.service';
// Removed webhook, now handled in payments.routes.ts
// Create booking (Patient only)
router.post(
  '/',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(createBookingSchema),
  BookingsController.createBooking
);

// List bookings (role dependent query)
router.get('/', authenticate, BookingsController.listBookings);
router.get('/current', authenticate, BookingsController.listBookings);
router.get('/nearby', authenticate, restrictTo(Role.STAFF), BookingsController.getNearbyBookings);

// Get specific booking
router.get('/:id', authenticate, BookingsController.getBooking);
router.get('/:id/professional', authenticate, restrictTo(Role.PATIENT, Role.STAFF, Role.ADMIN), async (req, res, next) => {
  try { res.json({ status: 'success', data: await BookingsService.getAssignedProfessional(req.params.id, req.user!.id, req.user!.role) }); }
  catch (error) { next(error); }
});

// Accept a pending booking (Staff only)
router.post(
  '/:id/accept',
  authenticate,
  restrictTo(Role.STAFF),
  BookingsController.acceptBooking
);

// Update progress status of a booking (Staff & Patient cancel options)
router.post(
  '/:id/status',
  authenticate,
  validate(updateBookingStatusSchema),
  BookingsController.updateBookingStatus
);

// Free slots for rescheduling a doctor booking to ?date=YYYY-MM-DD (IST).
router.get(
  '/:id/reschedule-slots',
  authenticate,
  validate(rescheduleSlotsSchema),
  BookingsController.getRescheduleSlots
);

// Reschedule a booking (patient owner or assigned staff)
router.patch(
  '/:id/reschedule',
  authenticate,
  validate(rescheduleBookingSchema),
  BookingsController.rescheduleBooking
);

// Reassign: release the current professional and re-broadcast (Patient only)
router.post(
  '/:id/reassign',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(reassignBookingSchema),
  BookingsController.reassignBooking
);

// Get attendance sessions
// What the provider recorded during the visit — summary, vitals, medications,
// prescription, attachments and any extra materials used.
router.get('/:id/visit-summary', authenticate, BookingsController.getVisitSummary);

router.get('/:id/sessions', authenticate, BookingsController.getBookingSessions);

// Verify attendance OTP (Staff only)
router.post('/:id/sessions/verify', authenticate, restrictTo(Role.STAFF), BookingsController.verifySessionOtp);

import { PaymentsController } from '../payments/payments.controller';

// Payment status and completion
router.get('/:bookingId/payment', authenticate, PaymentsController.getPaymentStatus);
router.post('/:bookingId/payment/complete', authenticate, restrictTo(Role.STAFF, Role.ADMIN), PaymentsController.completePayment);

export default router;
