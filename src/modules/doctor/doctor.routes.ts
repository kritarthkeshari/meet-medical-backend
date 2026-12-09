import { Router } from 'express';
import { DoctorController } from './doctor.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import { Role } from '@prisma/client';
import { 
  matchDoctorSchema, 
  matchDoctorSlotSchema,
  bookDoctorSchema, 
  updateDoctorSettingsSchema,
  getDoctorsSchema,
  getDoctorSlotsSchema,
  cancelBookingSchema,
  rescheduleBookingSchema
} from './doctor.schema';

const router = Router();

// 1. Discovery APIs (Public / Patient)
router.get('/specialities', DoctorController.getSpecialities);
// Registered before '/:doctorId' so the id param does not swallow it.
router.get('/specialities/:idOrName', DoctorController.getSpecialityDetail);
router.get('/symptoms', DoctorController.getSymptoms);

// Paginated list with filters
router.get('/', validate(getDoctorsSchema), DoctorController.getDoctors);

// Slot-aware match for a scheduled booking. Says whether the requested time is
// free for the best-matching doctor and, if not, which other slots and doctors
// are free that day. Registered before '/:doctorId'.
router.post(
  '/match',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(matchDoctorSlotSchema),
  DoctorController.matchForSlot
);

// Doctor details
router.get('/:doctorId', DoctorController.getDoctorDetails);

// Doctor slots
router.get('/:doctorId/slots', validate(getDoctorSlotsSchema), DoctorController.getDoctorSlots);

// Recommendations (match)
router.post(
  '/recommendations',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(matchDoctorSchema),
  DoctorController.findMatches
);

// 2. Booking APIs
router.post(
  '/bookings',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(bookDoctorSchema),
  DoctorController.createBooking
);

router.get(
  '/bookings/me',
  authenticate,
  restrictTo(Role.PATIENT),
  DoctorController.getPatientBookings
);

router.get(
  '/bookings/:bookingId',
  authenticate,
  restrictTo(Role.PATIENT, Role.STAFF, Role.ADMIN),
  DoctorController.getBookingDetails
);

router.patch(
  '/bookings/:bookingId/cancel',
  authenticate,
  validate(cancelBookingSchema),
  DoctorController.cancelBooking
);

router.patch(
  '/bookings/:bookingId/reschedule',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(rescheduleBookingSchema),
  DoctorController.rescheduleBooking
);

// 3. Legacy Doctor specific routes (i will move in v2)
router.patch(
  '/settings',
  authenticate,
  restrictTo(Role.STAFF),
  validate(updateDoctorSettingsSchema),
  DoctorController.updateSettings
);

export default router;
