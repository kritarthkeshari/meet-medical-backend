import { doctorAdminPricingSchema, reviewDoctorFees } from '../doctor/doctor-fee.service';
import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import * as service from './provider-admin.service';
import { setProviderAvailability } from './provider-availability';

/**
 * The admin's provider page: one provider's profile, full booking history,
 * wallet ledger, penalties and credits, and — for doctors — consultation
 * pricing. Admin only; mounted at /api/v1/admin/providers.
 */

const router = Router();
router.use(authenticate, restrictTo('ADMIN'));

const handle =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

const userParam = z.object({ userId: z.string().uuid('Invalid provider id') });

const historySchema = z.object({
  params: userParam,
  query: z.object({
    filter: z.enum(['ALL', 'UPCOMING', 'ACTIVE', 'COMPLETED', 'CANCELLED', 'RESCHEDULED']).optional(),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    search: z.string().trim().max(100).optional(),
  }),
});

const walletSchema = z.object({
  params: userParam,
  query: z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    type: z.enum(['EARNING', 'BONUS', 'DEDUCTION', 'WITHDRAWAL']).optional(),
  }),
});

const adjustmentSchema = z.object({
  params: userParam,
  body: z.object({
    amount: z.number().positive('Enter an amount greater than zero.').max(1_000_000),
    reason: z.string().trim().min(3, 'Give a reason — the provider sees it.').max(1000),
    bookingId: z.string().uuid().nullish(),
  }),
});

const pricingSchema = z.object({ params: userParam, body: doctorAdminPricingSchema });

router.post('/:userId/doctor-fee-requests/:requestId/review',
  validate(z.object({ params: userParam.extend({ requestId: z.string().uuid() }),
    body: z.object({ decision: z.enum(['APPROVED', 'REJECTED']), reviewNote: z.string().trim().max(1000).optional() }).strict() })),
  handle(async (req, res) => {
    res.json({ status: 'success', data: await reviewDoctorFees(req.user!.id, req.params.userId, req.params.requestId, req.body.decision, req.body.reviewNote) });
  }),
);

router.get(
  '/:userId',
  validate(z.object({ params: userParam })),
  handle(async (req, res) => {
    res.json({ status: 'success', data: await service.getProviderOverview(req.params.userId) });
  }),
);

router.get(
  '/:userId/bookings',
  validate(historySchema),
  handle(async (req, res) => {
    const q = req.query as z.infer<typeof historySchema>['query'];
    res.json({ status: 'success', data: await service.listProviderBookings(req.params.userId, q) });
  }),
);

router.get(
  '/:userId/wallet',
  validate(walletSchema),
  handle(async (req, res) => {
    const q = req.query as z.infer<typeof walletSchema>['query'];
    res.json({ status: 'success', data: await service.listProviderWallet(req.params.userId, q) });
  }),
);

router.post(
  '/:userId/penalty',
  validate(adjustmentSchema),
  handle(async (req, res) => {
    const result = await service.adjustProviderWallet(req.user!.id, req.params.userId, { ...req.body, kind: 'PENALTY' });
    res.status(201).json({ status: 'success', data: result });
  }),
);

router.post(
  '/:userId/credit',
  validate(adjustmentSchema),
  handle(async (req, res) => {
    const result = await service.adjustProviderWallet(req.user!.id, req.params.userId, { ...req.body, kind: 'CREDIT' });
    res.status(201).json({ status: 'success', data: result });
  }),
);

router.patch(
  '/:userId/doctor-pricing',
  validate(pricingSchema),
  handle(async (req, res) => {
    res.json({ status: 'success', data: await service.setDoctorPricing(req.user!.id, req.params.userId, req.body) });
  }),
);

const availabilitySchema = z.object({
  params: userParam,
  body: z
    .object({
      action: z.enum(['UNPUBLISH', 'PUBLISH', 'SUSPEND', 'LIFT_SUSPENSION', 'DEACTIVATE', 'ACTIVATE']),
      reason: z.string().trim().max(1000).nullish(),
      suspendedUntil: z.coerce.date().nullish(),
    })
    .refine((b) => b.action === 'SUSPEND' || !b.suspendedUntil, 'An end date only applies to a suspension.'),
});

/**
 * Takes a provider out of service or puts them back. There is deliberately no
 * delete: a provider's bookings, earnings and penalties are kept for good.
 */
router.post(
  '/:userId/availability',
  validate(availabilitySchema),
  handle(async (req, res) => {
    const result = await setProviderAvailability(req.user!.id, req.params.userId, {
      action: req.body.action,
      reason: req.body.reason ?? null,
      suspendedUntil: req.body.suspendedUntil ?? null,
    });
    res.json({ status: 'success', data: result });
  }),
);

export default router;
