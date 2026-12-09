import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { MembershipBillingCycle, MembershipEnquiryStatus, MembershipStatus, Role } from '@prisma/client';
import { authenticate, optionalAuth, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { idParams, moneyField, optionalText, phoneField, textList } from '../../utils/storefront';
import { MembershipsService } from './memberships.service';

const fields = z.object({
  title: z.string().trim().min(1, 'Title is required').max(120),
  subtitle: optionalText(200),
  price: moneyField,
  // Checked for null first: z.coerce would turn a cleared price into 0.
  originalPrice: z.union([z.null(), moneyField]).optional(),
  billingCycle: z.nativeEnum(MembershipBillingCycle),
  features: textList.optional(),
  isPopular: z.boolean().optional(),
  badgeText: optionalText(40),
  paymentEnabled: z.boolean().optional(),
  enquiryEnabled: z.boolean().optional(),
  displayOrder: z.coerce.number().int().optional(),
  isActive: z.boolean().optional(),
});

const router = Router();
const admin = [authenticate, restrictTo(Role.ADMIN)];
const patient = [authenticate, restrictTo(Role.PATIENT)];
const byId = validate(z.object({ params: idParams }));

router.get('/', async (_req, res) => {
  res.json({ status: 'success', data: { packages: await MembershipsService.listActive() } });
});
// Open to visitors who have not signed up, so it gets its own, tighter limit.
router.post('/enquiries', rateLimit({
  windowMs: 10 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  message: { status: 'error', message: 'Too many enquiries. Please try again later.' },
}), optionalAuth, validate(z.object({
  body: z.object({
    packageId: z.string().uuid(),
    fullName: z.string().trim().min(2, 'Full name is required').max(120),
    phone: phoneField,
    email: z.string().trim().email('Enter a valid email').max(160),
    callbackTime: optionalText(80),
    notes: optionalText(2000),
  }),
})), async (req, res) => {
  await MembershipsService.enquire(req.user?.id, req.body);
  res.status(201).json({ status: 'success', message: 'Enquiry received.' });
});

router.post('/checkout', ...patient, validate(z.object({
  body: z.object({ packageId: z.string().uuid(), promoCode: optionalText(40) }),
})), async (req, res) => {
  res.status(201).json({ status: 'success', data: await MembershipsService.checkout(req.user!.id, req.body.packageId, req.body.promoCode) });
});
router.get('/mine', ...patient, async (req, res) => {
  res.json({ status: 'success', data: { subscriptions: await MembershipsService.mine(req.user!.id) } });
});
router.post('/mine/:id/verify', ...patient, validate(z.object({
  params: idParams,
  body: z.object({ orderId: z.string().min(1), paymentId: z.string().min(1), signature: z.string().min(1) }),
})), async (req, res) => {
  res.json({ status: 'success', data: { subscription: await MembershipsService.verify(req.user!.id, req.params.id, req.body) } });
});
router.post('/mine/:id/reconcile', ...patient, byId, async (req, res) => {
  res.json({ status: 'success', data: { subscription: await MembershipsService.reconcile(req.user!.id, req.params.id) } });
});

router.get('/admin/enquiries', ...admin, validate(z.object({
  query: z.object({ status: z.nativeEnum(MembershipEnquiryStatus).optional() }).passthrough(),
})), async (req, res) => {
  res.json({ status: 'success', data: await MembershipsService.listEnquiries(req.query) });
});
router.patch('/admin/enquiries/:id', ...admin, validate(z.object({
  params: idParams, body: z.object({ status: z.nativeEnum(MembershipEnquiryStatus) }),
})), async (req, res) => {
  res.json({ status: 'success', data: { item: await MembershipsService.updateEnquiry(req.params.id, req.body.status) } });
});
router.get('/admin/subscriptions', ...admin, validate(z.object({
  query: z.object({ status: z.nativeEnum(MembershipStatus).optional() }).passthrough(),
})), async (req, res) => {
  res.json({ status: 'success', data: await MembershipsService.listSubscriptions(req.query) });
});

router.get('/admin', ...admin, async (_req, res) => {
  res.json({ status: 'success', data: { items: await MembershipsService.listAll() } });
});
router.post('/admin', ...admin, validate(z.object({ body: fields })), async (req, res) => {
  res.status(201).json({ status: 'success', data: { item: await MembershipsService.create(req.body) } });
});
router.patch('/admin/:id', ...admin, validate(z.object({ params: idParams, body: fields.partial() })), async (req, res) => {
  res.json({ status: 'success', data: { item: await MembershipsService.update(req.params.id, req.body) } });
});
router.delete('/admin/:id', ...admin, byId, async (req, res) => {
  await MembershipsService.remove(req.params.id);
  res.json({ status: 'success', message: 'Package deleted.' });
});

export default router;
