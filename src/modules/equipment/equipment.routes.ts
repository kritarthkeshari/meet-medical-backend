import { Router } from 'express';
import { EquipmentController } from './equipment.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { createEquipmentRentalSchema, updateEquipmentRentalStatusSchema, returnEquipmentSchema } from './equipment.schema';
import { Role } from '@prisma/client';

const router = Router();

// Create an equipment rental (Patient only)
router.post(
  '/rent',
  authenticate,
  restrictTo(Role.PATIENT),
  validate(createEquipmentRentalSchema),
  EquipmentController.createRental
);

// List rentals (role-dependent query)
router.get('/', authenticate, EquipmentController.getMyRentals);

// Get single rental by ID
router.get('/:id', authenticate, EquipmentController.getRentalById);

// Update rental status (role-guarded in service)
router.post(
  '/:id/status',
  authenticate,
  validate(updateEquipmentRentalStatusSchema),
  EquipmentController.updateRentalStatus
);

// Process equipment return (Patient/Vendor/Admin)
router.post(
  '/:id/return',
  authenticate,
  validate(returnEquipmentSchema),
  EquipmentController.returnEquipment
);

export default router;
