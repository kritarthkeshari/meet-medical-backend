import { Router } from 'express';
import { EMRController } from './emr.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { createEMRSchema } from './emr.schema';
import { Role } from '@prisma/client';

const router = Router();

// Write new EMR (Doctors and Nurses only, checked in controller/service)
router.post(
  '/',
  authenticate,
  restrictTo(Role.STAFF),
  validate(createEMRSchema),
  EMRController.createRecord
);

// View EMR history (accessible by patient, staff, or admin; ownership checked inside)
router.get(
  '/patient/:patientId',
  authenticate,
  EMRController.getPatientEMR
);

export default router;
