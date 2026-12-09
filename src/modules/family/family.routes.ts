import { Router } from 'express';
import { FamilyController } from './family.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { addFamilyMemberSchema, updateFamilyMemberSchema, removeFamilyMemberSchema } from './family.schema';

const router = Router();

// Add a family member (by phone number)
router.post(
  '/members',
  authenticate,
  validate(addFamilyMemberSchema),
  FamilyController.addMember
);

// Get all family members
router.get('/members', authenticate, FamilyController.getMembers);

// Update a family member (relationship, EMR permissions)
router.put(
  '/members/:id',
  authenticate,
  validate(updateFamilyMemberSchema),
  FamilyController.updateMember
);

// Remove a family member link
router.delete(
  '/members/:id',
  authenticate,
  validate(removeFamilyMemberSchema),
  FamilyController.removeMember
);

export default router;
