import { Router } from 'express';
import { z } from 'zod';
import { Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { idParams } from '../../utils/storefront';
import { FRANCHISE_STATUSES, FranchiseService, PAYOUT_STATUSES, REFERRAL_STATUSES } from './franchise.service';
import { FranchiseController } from './franchise.controller';
import { franchiseAuth } from './franchise.middleware';

const router = Router();

// Public — onboarding & auth.
router.post('/apply', FranchiseController.apply);
router.post('/login', FranchiseController.login);
router.post('/application_status', FranchiseController.applicationStatus);

// Protected — require a valid franchise JWT (franchiseId comes from the token,
// never the request body).
router.post('/dashboard', franchiseAuth, FranchiseController.dashboard);
router.post('/profile', franchiseAuth, FranchiseController.profile);
router.post('/edit_profile', franchiseAuth, FranchiseController.editProfile);
router.post('/referral_list', franchiseAuth, FranchiseController.referralList);
router.post('/wallet_list', franchiseAuth, FranchiseController.walletList);
router.post('/payout_request', franchiseAuth, FranchiseController.payoutRequest);
router.post('/doctor_list', franchiseAuth, FranchiseController.doctorList);
router.post('/patient_list', franchiseAuth, FranchiseController.patientList);
router.post('/booking_list', franchiseAuth, FranchiseController.bookingList);
router.post('/add_patient', franchiseAuth, FranchiseController.addPatient);
router.post('/add_doctor', franchiseAuth, FranchiseController.addDoctor);

// Admin — review applications and referrals.
const admin = [authenticate, restrictTo(Role.ADMIN)];
router.get('/admin/franchises', ...admin, validate(z.object({
  query: z.object({ status: z.enum(FRANCHISE_STATUSES).optional() }).passthrough(),
})), async (req, res) => {
  res.json({ status: 'success', data: await FranchiseService.adminFranchises(req.query) });
});
router.patch('/admin/franchises/:id', ...admin, validate(z.object({
  params: idParams, body: z.object({ status: z.enum(FRANCHISE_STATUSES) }),
})), async (req, res) => {
  res.json({ status: 'success', data: { item: await FranchiseService.adminSetStatus(req.params.id, req.body.status) } });
});
router.get('/admin/referrals', ...admin, validate(z.object({
  query: z.object({ status: z.enum(REFERRAL_STATUSES).optional() }).passthrough(),
})), async (req, res) => {
  res.json({ status: 'success', data: await FranchiseService.adminReferrals(req.query) });
});
router.post('/admin/referrals/:id/review', ...admin, validate(z.object({
  params: idParams, body: z.object({ decision: z.enum(['APPROVE', 'REJECT']) }),
})), async (req, res) => {
  res.json({ status: 'success', data: { item: await FranchiseService.adminReviewReferral(req.params.id, req.body.decision === 'APPROVE') } });
});
router.get('/admin/payouts', ...admin, validate(z.object({
  query: z.object({ status: z.enum(PAYOUT_STATUSES).optional() }).passthrough(),
})), async (req, res) => {
  res.json({ status: 'success', data: await FranchiseService.adminPayouts(req.query) });
});
router.post('/admin/payouts/:id/review', ...admin, validate(z.object({
  params: idParams,
  body: z.object({ decision: z.enum(['PAID', 'REJECT']), reference: z.string().trim().max(120).optional() }),
})), async (req, res) => {
  res.json({ status: 'success', data: { item: await FranchiseService.adminReviewPayout(req.params.id, req.body.decision === 'PAID', req.body.reference) } });
});

export default router;
