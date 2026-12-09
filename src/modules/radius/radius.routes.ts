import { Router } from 'express';
import { Role } from '@prisma/client';
import { RadiusController } from './radius.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import {
  createRadiusRequestSchema,
  listRadiusRequestsSchema,
  rejectRadiusRequestSchema,
  reviewRadiusRequestSchema,
  setStaffRadiusSchema,
} from './radius.schema';

const router = Router();

// ── Admin ────────────────────────────────────────────────────────────────────
// Before the staff routes so '/admin/...' is never shadowed.

router.get(
  '/admin/requests',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(listRadiusRequestsSchema),
  RadiusController.listRequests
);

router.post(
  '/admin/requests/:id/approve',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(reviewRadiusRequestSchema),
  RadiusController.approveRequest
);

router.post(
  '/admin/requests/:id/reject',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(rejectRadiusRequestSchema),
  RadiusController.rejectRequest
);

router.patch(
  '/admin/staff/:staffId/radius',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(setStaffRadiusSchema),
  RadiusController.setStaffRadius
);

// ── Staff ────────────────────────────────────────────────────────────────────

router.get('/me', authenticate, restrictTo(Role.STAFF), RadiusController.getMyRadius);

router.get('/requests/me', authenticate, restrictTo(Role.STAFF), RadiusController.getMyRequests);

router.post(
  '/requests',
  authenticate,
  restrictTo(Role.STAFF),
  validate(createRadiusRequestSchema),
  RadiusController.createRequest
);

export default router;
