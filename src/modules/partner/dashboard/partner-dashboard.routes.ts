import { Router } from 'express';
import { Role } from '@prisma/client';
import { PartnerDashboardController } from './partner-dashboard.controller';
import { authenticate, restrictTo } from '../../../middleware/auth.middleware';

const router = Router();

// Shared by all five provider roles; the service switches on staffType/vendor.
router.get(
  '/stats',
  authenticate,
  restrictTo(Role.STAFF, Role.VENDOR),
  PartnerDashboardController.getStats
);

export default router;
