import { Router } from 'express';
import { Role } from '@prisma/client';
import { SettingsController } from './settings.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';

const router = Router();

router.get('/service-sliders', SettingsController.getServiceSlider);
router.get('/admin/service-sliders', authenticate, restrictTo(Role.ADMIN), SettingsController.adminGetServiceSliders);
router.put('/admin/service-sliders/:placement', authenticate, restrictTo(Role.ADMIN), SettingsController.adminSetServiceSlider);

// Emergency Safety Check before a Doctor Home Visit. Public read, admin write.
router.get('/emergency-safety-check', SettingsController.getEmergencySafetyCheck);
router.get('/admin/emergency-safety-check', authenticate, restrictTo(Role.ADMIN), SettingsController.getEmergencySafetyCheck);
router.put('/admin/emergency-safety-check', authenticate, restrictTo(Role.ADMIN), SettingsController.adminSetEmergencySafetyCheck);

// Booking rates. Public: the patient app prices a plan before any sign-in, and
// a hardcoded fallback there is exactly what caused the mismatch.
router.get('/pricing', SettingsController.getPricingConfig);

router.put(
  '/admin/pricing',
  authenticate,
  restrictTo(Role.ADMIN),
  SettingsController.adminSetPricingConfig
);

// Docnity's commission % per non-doctor provider role. Admin only.
router.get('/admin/commission', authenticate, restrictTo(Role.ADMIN), SettingsController.adminGetCommissionConfig);
router.put('/admin/commission', authenticate, restrictTo(Role.ADMIN), SettingsController.adminSetCommissionConfig);
// One provider's own commission (kind = staff | vendor); null clears it.
router.get('/admin/commission/:kind/:id', authenticate, restrictTo(Role.ADMIN), SettingsController.adminGetProviderCommission);
router.put('/admin/commission/:kind/:id', authenticate, restrictTo(Role.ADMIN), SettingsController.adminSetProviderCommission);

// Any authenticated partner needs this to render the QR at collection time.
router.get('/payment', authenticate, SettingsController.getPaymentConfig);

router.get(
  '/admin/payment',
  authenticate,
  restrictTo(Role.ADMIN),
  SettingsController.adminGetPaymentConfig
);

router.put(
  '/admin/payment',
  authenticate,
  restrictTo(Role.ADMIN),
  SettingsController.adminSetPaymentConfig
);

// Brand logo and name printed on prescriptions. Public read, admin write.
router.get('/branding', SettingsController.getBrandingConfig);

router.put(
  '/admin/branding',
  authenticate,
  restrictTo(Role.ADMIN),
  SettingsController.adminSetBrandingConfig
);

export default router;
