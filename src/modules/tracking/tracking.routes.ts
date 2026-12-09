import { Router } from 'express';
import { TrackingController } from './tracking.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import { Role } from '@prisma/client';
import { liveLocationSchema } from './tracking.schema';

const router = Router();

// Endpoint for staff (doctors, nurses, ambulance) to post live locations via HTTP 
router.post(
  '/live',
  authenticate,
  restrictTo(Role.STAFF),
  validate(liveLocationSchema),
  TrackingController.updateLiveLocation
);

export default router;
