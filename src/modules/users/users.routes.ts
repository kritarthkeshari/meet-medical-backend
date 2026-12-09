import { Router } from 'express';
import { UsersController } from './users.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import {
  updatePatientSchema,
  updateStaffSchema,
  updateLocationSchema,
  verifyStaffSchema,
} from './users.schema';
import { Role } from '@prisma/client';
import { upload } from '../../middleware/upload.middleware';
import { setPatientAvatar, removePatientAvatar } from './patient-avatar.service';
import { UsersService } from './users.service';

const router = Router();

// Retrieve self profile (both patient and staff)
router.get('/me', authenticate, UsersController.getMe);
router.get('/me/saved-services', authenticate, UsersController.getSavedServices);
router.put('/me/saved-services', authenticate, UsersController.saveService);
router.delete('/me/saved-services/:kind/:referenceId', authenticate, UsersController.unsaveService);

// Update self profile (runs middleware checks inside controller depending on role)
router.put('/me', authenticate, UsersController.updateMyProfile);

// --- Patient profile picture ---
// Upload-and-attach in one step; the previous picture's file is deleted.
router.post('/me/avatar', authenticate, restrictTo(Role.PATIENT), upload.single('file'), async (req, res, next) => {
  try {
    const key = await setPatientAvatar(req.user!.id, req.file);
    res.status(200).json({ status: 'success', message: 'Profile picture updated', data: { key, profile: await UsersService.getProfile(req.user!.id) } });
  } catch (error) { next(error); }
});
router.delete('/me/avatar', authenticate, restrictTo(Role.PATIENT), async (req, res, next) => {
  try {
    await removePatientAvatar(req.user!.id);
    res.status(200).json({ status: 'success', message: 'Profile picture removed', data: { profile: await UsersService.getProfile(req.user!.id) } });
  } catch (error) { next(error); }
});

// --- Patient Addresses ---
router.get('/me/addresses', authenticate, restrictTo(Role.PATIENT), UsersController.getAddresses);
router.post('/me/addresses', authenticate, restrictTo(Role.PATIENT), UsersController.addAddress);
router.put('/me/addresses/:id', authenticate, restrictTo(Role.PATIENT), UsersController.updateAddress);
router.delete('/me/addresses/:id', authenticate, restrictTo(Role.PATIENT), UsersController.deleteAddress);

// --- Saved Patient Details ---
router.get('/me/saved-details', authenticate, restrictTo(Role.PATIENT), UsersController.getSavedDetails);
router.post('/me/saved-details', authenticate, restrictTo(Role.PATIENT), UsersController.addSavedDetail);
router.put('/me/saved-details/:id', authenticate, restrictTo(Role.PATIENT), UsersController.updateSavedDetail);
router.delete('/me/saved-details/:id', authenticate, restrictTo(Role.PATIENT), UsersController.deleteSavedDetail);

// Update staff live GPS coordinates (Staff only)
router.post(
  '/me/location',
  authenticate,
  restrictTo(Role.STAFF),
  validate(updateLocationSchema),
  UsersController.updateMyLocation
);

// Approve or reject staff documents (Admin only)
router.post(
  '/staff/:id/verify',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(verifyStaffSchema),
  UsersController.verifyStaffProfile
);

export default router;
