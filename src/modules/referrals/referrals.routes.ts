import { Router } from 'express';
import { Role } from '@prisma/client';
import { ReferralsController } from './referrals.controller';
import { ReferralsAdminController } from './referrals.admin.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { applyReferralCodeSchema } from './referrals.schema';

const router = Router();

// ── The referral desk ──────────────────────────────────────────────────────
// Registered before the member routes so a path like `/admin/codes` is never
// read as a code.
router.get('/admin/overview', authenticate, restrictTo(Role.ADMIN), ReferralsAdminController.overview);
router.get('/admin/referrals', authenticate, restrictTo(Role.ADMIN), ReferralsAdminController.listReferrals);
router.get('/admin/codes', authenticate, restrictTo(Role.ADMIN), ReferralsAdminController.listCodes);
router.patch('/admin/codes/:id', authenticate, restrictTo(Role.ADMIN), ReferralsAdminController.updateCode);
router.get('/admin/referrers/:userId', authenticate, restrictTo(Role.ADMIN), ReferralsAdminController.referrer);
router.get('/admin/settings', authenticate, restrictTo(Role.ADMIN), ReferralsAdminController.getSettings);
router.patch('/admin/settings', authenticate, restrictTo(Role.ADMIN), ReferralsAdminController.updateSettings);

// Get or generate my referral code
router.get('/my-code', authenticate, ReferralsController.getMyReferralCode);

// Apply a referral code
router.post(
  '/apply',
  authenticate,
  validate(applyReferralCodeSchema),
  ReferralsController.applyReferralCode
);

// Get my reward history and total points
router.get('/my-rewards', authenticate, ReferralsController.getMyRewards);

// Public leaderboard
router.get('/leaderboard', ReferralsController.getLeaderboard);

export default router;
