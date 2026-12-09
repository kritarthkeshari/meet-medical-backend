import { Router } from 'express';
import { NursingController } from './nursing.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import { upload } from '../../middleware/upload.middleware';
import { Role } from '@prisma/client';
import {
  createNursingRequestSchema,
  rescheduleRequestSchema,
  cancelRequestSchema,
  uploadReportSchema,
  submitReviewSchema,
  careQuoteSchema,
  lockedDatesSchema,
  recurringQuoteSchema,
  recurringSetupSchema,
  longTermQuoteSchema,
} from './nursing.schema';
import { quoteLongTerm } from './long-term-quote';
import { quoteRecurring, recurringSetup } from './recurring-quote';
import prisma from '../../utils/prisma';
import { BadRequestError } from '../../utils/errors';
import { quoteCare, shiftsForService } from './care-pricing';
import { addDays, istParts, lockCalendar, serviceTypesForNursingType } from '../scheduling/slot-locks.service';
import { availabilityVersion, noStore } from '../scheduling/availability-events';

const router = Router();

// Nursing Services & Care Plans
// What the patient saves by booking a longer stay. Public: the app shows it in
// the price breakdown before anything is booked.
router.get('/duration-discount', NursingController.getDurationDiscount);

// Shifts offered for duration care, and the server's price for a care
// booking (package or custom days, nurses, shift). Public: the app shows them
// before anything is booked, and the booking is charged the same quote.
router.get('/shifts', noStore, async (req, res, next) => {
  try {
    const serviceId = typeof req.query.serviceId === 'string' ? req.query.serviceId : undefined;
    res.json({ status: 'success', data: await shiftsForService(serviceId) });
  } catch (error) { next(error); }
});
router.post('/care-quote', noStore, validate(careQuoteSchema), async (req, res, next) => {
  try {
    const b = req.body;
    const quote = await quoteCare({
      nursingServiceId: b.serviceId,
      carePlanId: b.carePlanId ?? null,
      days: b.days ?? null,
      nurseCount: b.nurseCount ?? 1,
      shiftId: b.shiftId ?? null,
      shiftName: b.shiftName ?? null,
      packageShiftId: b.packageShiftId ?? null,
      lat: b.lat ?? null,
      lng: b.lng ?? null,
      startDate: b.startDate ?? null,
    });
    res.json({ status: 'success', data: quote });
  } catch (error) { next(error); }
});
// Long-term care over a date range on chosen days of the week: the care days
// it covers and their price (package or custom per-day rate × care days,
// nurses, shift, long-stay saving). The booking is re-priced from the same code.
router.post('/long-term-quote', noStore, validate(longTermQuoteSchema), async (req, res, next) => {
  try {
    const b = req.body;
    const quote = await quoteLongTerm({
      nursingServiceId: b.serviceId,
      carePlanId: b.carePlanId ?? null,
      nurseCount: b.nurseCount ?? 1,
      shiftId: b.shiftId ?? null,
      shiftName: b.shiftName ?? null,
      packageShiftId: b.packageShiftId ?? null,
      lat: b.lat ?? null,
      lng: b.lng ?? null,
      fallbackStartMinute: b.startMinute ?? null,
      schedule: b.schedule,
    });
    res.json({ status: 'success', data: quote });
  } catch (error) { next(error); }
});
// Dates and windows an admin has closed, for a booking calendar. Any of
// serviceId / serviceType / staffId narrows it to what reaches that booking.
router.get('/locked-dates', noStore, validate(lockedDatesSchema), async (req, res, next) => {
  try {
    const q = req.query as Record<string, string | undefined>;
    const today = istParts(new Date()).dateKey;
    const from = q.from && q.from >= today ? q.from : today;
    const to = q.to && q.to >= from ? q.to : addDays(from, 60);
    if (to > addDays(from, 370)) throw new BadRequestError('Ask for at most a year of dates at a time.');
    let serviceTypes = q.serviceType ? [q.serviceType] : [];
    if (q.serviceId) {
      const service = await prisma.nursingService.findUnique({ where: { id: q.serviceId }, select: { type: true } });
      serviceTypes = [...serviceTypes, ...serviceTypesForNursingType(service?.type)];
    }
    res.json({
      status: 'success',
      data: {
        from,
        to,
        lockedDates: await lockCalendar(
          { nursingServiceId: q.serviceId ?? null, staffProfileId: q.staffId ?? null, serviceTypes },
          from,
          to,
        ),
      },
    });
  } catch (error) { next(error); }
});

// Recurring schedule (days of the week × visits per day over a date range):
// the service's admin settings, and the server's count and price for a
// schedule. The booking is re-priced from the same code.
router.get('/services/:serviceId/recurring', noStore, validate(recurringSetupSchema), async (req, res, next) => {
  try {
    const q = req.query as { lat?: number; lng?: number };
    res.json({ status: 'success', data: await recurringSetup(req.params.serviceId, q.lat, q.lng) });
  } catch (error) { next(error); }
});
router.post('/recurring-quote', noStore, validate(recurringQuoteSchema), async (req, res, next) => {
  try {
    const b = req.body;
    const quote = await quoteRecurring({
      serviceId: b.serviceId,
      request: b.schedule,
      lat: b.lat ?? null,
      lng: b.lng ?? null,
      kitSelection: b.medicalKitSelection ?? null,
    });
    const { verifiedKitSelection: _kit, ...publicQuote } = quote;
    void _kit;
    res.json({ status: 'success', data: publicQuote });
  } catch (error) { next(error); }
});

router.get('/services', NursingController.getServices);
router.get('/services/:serviceId/slots', noStore, NursingController.getServiceSlots);
// The current availability version, for a client checking whether it missed a change.
router.get('/availability-version', noStore, (_req, res) => {
  res.json({ status: 'success', data: { version: availabilityVersion() } });
});
router.get('/services/:serviceId', NursingController.getServiceDetails);

router.get('/care-plans', NursingController.getCarePlans);
router.get('/care-plans/:planId', NursingController.getCarePlanDetails);

// Patient Routes

// Nursing Requests
router.post(
  '/requests',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(createNursingRequestSchema),
  NursingController.createRequest
);

router.get(
  '/requests/me',
  authenticate,
  restrictTo(Role.PATIENT),
  NursingController.getPatientRequests
);

// Staff (Nurse) Routes
// NOTE: this MUST stay above '/requests/:requestId', otherwise Express matches
// "staff" as a requestId and the route 404s with "Request not found".
router.get(
  '/requests/staff',
  authenticate,
  restrictTo(Role.STAFF),
  NursingController.getStaffRequests
);

router.get(
  '/requests/:requestId',
  authenticate,
  NursingController.getRequestDetails
);

router.patch(
  '/requests/:requestId/cancel',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(cancelRequestSchema),
  NursingController.cancelRequest
);

router.patch(
  '/requests/:requestId/reschedule',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(rescheduleRequestSchema),
  NursingController.rescheduleRequest
);

router.patch(
  '/requests/:requestId/status',
  authenticate,
  restrictTo(Role.STAFF),
  NursingController.updateRequestStatus
);

// Reports
router.post(
  '/requests/:requestId/reports',
  authenticate,
  restrictTo(Role.PATIENT),
  upload.single('file'),
  validate(uploadReportSchema), // to validate body.description
  NursingController.uploadReport
);

router.get(
  '/requests/:requestId/reports',
  authenticate,
  restrictTo(Role.PATIENT, Role.STAFF, Role.ADMIN),
  NursingController.getReports
);

router.delete(
  '/requests/:requestId/reports/:reportId',
  authenticate,
  restrictTo(Role.PATIENT),
  NursingController.deleteReport
);

// Tracking & Assigned Nurse
router.get(
  '/requests/:requestId/status',
  authenticate,
  NursingController.getRequestStatus
);

router.get(
  '/requests/:requestId/timeline',
  authenticate,
  NursingController.getRequestTimeline
);

router.get(
  '/requests/:requestId/nurse',
  authenticate,
  NursingController.getAssignedNurse
);

// Reviews
router.post(
  '/requests/:requestId/review',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(submitReviewSchema),
  NursingController.submitReview
);

export default router;
