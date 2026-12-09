import { Router } from 'express';
import { LabsController } from './labs.controller';
import { LabsCatalogController } from './labs.catalog.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { createLabBookingSchema, updateLabBookingStatusSchema, uploadReportSchema } from './labs.schema';
import { Role } from '@prisma/client';
import { LabReportsController } from './lab-reports.controller';
import { upload } from '../../middleware/upload.middleware';

const router = Router();

// ── Lab catalogue (standalone, admin-managed) ───────────────────────────────
// NOTE: these must be registered before the `/:id` booking route below, or a
// path like `/categories` would be captured as a booking id.

// Public browse (no login needed — catalogue is marketing content).
router.get('/categories', LabsCatalogController.getCategories);
router.get('/tests', LabsCatalogController.getTests);
router.get('/tests/:id', LabsCatalogController.getTest);

// Admin management
router.get('/admin/categories', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.adminGetCategories);
router.post('/admin/categories', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.createCategory);
router.patch('/admin/categories/:id', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.updateCategory);
router.delete('/admin/categories/:id', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.deleteCategory);

router.get('/admin/tests', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.adminGetTests);
router.post('/admin/tests', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.createTest);
router.patch('/admin/tests/:id', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.updateTest);
router.delete('/admin/tests/:id', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.deleteTest);

router.get('/admin/packages', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.getPackages);
router.post('/admin/packages', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.createPackage);
router.patch('/admin/packages/:id', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.updatePackage);
router.delete('/admin/packages/:id', authenticate, restrictTo(Role.ADMIN), LabsCatalogController.deletePackage);

// ── Reports and letterheads ────────────────────────────────────────────────
// A lab booking is a ServiceBooking of type LAB_TEST — what the patient made at
// checkout — so reports hang off that, and these routes sit beside the
// catalogue rather than inside the unused LabTestBooking flow.

// What the patient may see: their own released reports, and the file itself.
router.get('/reports/mine', authenticate, LabReportsController.myReports);
router.get('/reports/:id/file', authenticate, LabReportsController.openReport);

// Admin: the bookings themselves.
router.get('/admin/bookings', authenticate, restrictTo(Role.ADMIN), LabReportsController.listBookings);
// Sidebar badge: lab bookings made in the last 24 hours.
router.get('/admin/bookings/counts', authenticate, restrictTo(Role.ADMIN), LabReportsController.bookingCounts);

// Admin: letterheads. `preview` before `:id` so it is not read as one.
router.get('/admin/letterheads', authenticate, restrictTo(Role.ADMIN), LabReportsController.listLetterheads);
router.post(
  '/admin/letterheads',
  authenticate,
  restrictTo(Role.ADMIN),
  upload.single('file'),
  LabReportsController.createLetterhead,
);
router.post(
  '/admin/letterheads/preview',
  authenticate,
  restrictTo(Role.ADMIN),
  upload.fields([
    { name: 'file', maxCount: 1 },
    { name: 'report', maxCount: 1 },
  ]),
  LabReportsController.previewLetterhead,
);
router.post(
  '/admin/letterheads/measure',
  authenticate,
  restrictTo(Role.ADMIN),
  upload.single('file'),
  LabReportsController.measureLetterhead,
);
router.patch('/admin/letterheads/:id', authenticate, restrictTo(Role.ADMIN), LabReportsController.updateLetterhead);
router.delete('/admin/letterheads/:id', authenticate, restrictTo(Role.ADMIN), LabReportsController.deleteLetterhead);

// Admin: reports against a booking.
router.get('/admin/bookings/:bookingId/reports', authenticate, restrictTo(Role.ADMIN), LabReportsController.bookingReports);
router.post(
  '/admin/bookings/:bookingId/reports',
  authenticate,
  restrictTo(Role.ADMIN),
  upload.single('file'),
  LabReportsController.addReport,
);
router.post(
  '/admin/bookings/:bookingId/reports/bulk',
  authenticate,
  restrictTo(Role.ADMIN),
  upload.array('files', 20),
  LabReportsController.addReports,
);
router.post(
  '/admin/bookings/:bookingId/reports/release-all',
  authenticate,
  restrictTo(Role.ADMIN),
  LabReportsController.releaseAll,
);
router.post('/admin/reports/:id/compose', authenticate, restrictTo(Role.ADMIN), LabReportsController.recomposeReport);
router.post('/admin/reports/:id/release', authenticate, restrictTo(Role.ADMIN), LabReportsController.releaseReport);
router.post('/admin/reports/:id/withdraw', authenticate, restrictTo(Role.ADMIN), LabReportsController.withdrawReport);
router.delete('/admin/reports/:id', authenticate, restrictTo(Role.ADMIN), LabReportsController.deleteReport);

// Book a lab test (Patient only)
router.post(
  '/book',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(createLabBookingSchema),
  LabsController.bookLabTest
);

// List lab bookings (role-dependent)
router.get('/', authenticate, LabsController.getMyLabBookings);

// Get single lab booking by ID
router.get('/:id', authenticate, LabsController.getLabBookingById);

// Update lab booking status
router.post(
  '/:id/status',
  authenticate,
  validate(updateLabBookingStatusSchema),
  LabsController.updateLabBookingStatus
);

// Upload lab report (Vendor or Admin)
router.post(
  '/:id/report',
  authenticate,
  restrictTo(Role.VENDOR, Role.ADMIN),
  validate(uploadReportSchema),
  LabsController.uploadReport
);

export default router;
