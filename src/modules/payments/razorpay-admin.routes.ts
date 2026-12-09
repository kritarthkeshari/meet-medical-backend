import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import prisma from '../../utils/prisma';
import { BadRequestError } from '../../utils/errors';
import { logAudit } from '../../utils/logger';
import validate from '../../middleware/validate.middleware';
import { PaymentActor } from './razorpay-ledger.service';
import { automationSettingsSchema, readAutomationSettings, saveAutomationSettings } from './razorpay-automation.service';
import { RazorpayAdminService } from './razorpay-admin.service';
import { RazorpayRefundService } from './razorpay-refund.service';

/**
 * Mounted under admin.routes, after its authenticate + restrictTo(ADMIN), so every
 * route here is admin-only.
 */
const router = Router();

const paymentId = z.string().regex(/^pay_[A-Za-z0-9]+$/, 'Not a Razorpay payment id');
const reason = z.string().trim().min(5, 'Give a reason of at least 5 characters').max(500);
const paymentParams = z.object({ id: paymentId });
const withReason = z.object({ params: paymentParams, body: z.object({ reason }) });

const listSchema = z.object({ query: z.object({
  search: z.string().max(100).optional(),
  status: z.enum(['created', 'authorized', 'captured', 'refunded', 'failed']).optional(),
  service: z.string().max(40).optional(),
  flag: z.string().max(40).optional(),
  attention: z.enum(['true', 'false']).optional(),
  refund: z.enum(['none', 'partial', 'full', 'open']).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}) });

const refundListSchema = z.object({ query: z.object({
  status: z.string().max(20).optional(),
  source: z.string().max(20).optional(),
  search: z.string().max(100).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}) });

const refundSchema = z.object({ params: paymentParams, body: z.object({
  amountPaise: z.number().int().positive().optional(),
  full: z.boolean().optional(),
  reason,
  idempotencyKey: z.string().uuid('Request id must be a UUID'),
  acknowledgeRisk: z.boolean().optional(),
}).refine((body) => Boolean(body.full) !== (body.amountPaise !== undefined), { message: 'Send either full or amountPaise.' }) });

const refundActionSchema = z.object({ params: z.object({ refundId: z.string().uuid() }), body: z.object({ reason }) });
const releaseSchema = z.object({ params: paymentParams, body: z.object({ reason, bookingRefundId: z.string().uuid() }) });
const syncSchema = z.object({ body: z.object({ from: z.string().datetime().optional(), to: z.string().datetime().optional() }) });
const automationSchema = z.object({ body: z.object({ reason, settings: automationSettingsSchema }) });

async function actorOf(req: Request): Promise<PaymentActor> {
  const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true, phone: true } });
  return { type: 'ADMIN', userId: req.user!.id, name: user?.name ?? user?.phone ?? req.user!.id };
}

/** Razorpay's SDK rejects with a plain object, not an Error. Turn that into something readable. */
const handle = (work: (req: Request, res: Response) => Promise<unknown>, status = 200) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await work(req, res);
      res.status(status).json({ status: 'success', data });
    } catch (error: any) {
      if (error?.error?.description && !(error instanceof Error)) {
        next(new BadRequestError(`Razorpay: ${error.error.description}`));
        return;
      }
      next(error);
    }
  };

const audited = async (req: Request, action: string, details: string) =>
  logAudit(action, req.user!.id, details, req.ip);

router.get('/', validate(listSchema), handle((req) => {
  const q = req.query as any;
  return RazorpayAdminService.list({ ...q, attention: q.attention === 'true', page: q.page ? Number(q.page) : undefined, limit: q.limit ? Number(q.limit) : undefined });
}));
router.get('/stats', handle(() => RazorpayAdminService.stats()));
router.post('/sync', validate(syncSchema), handle(async (req) => RazorpayAdminService.sync(req.body, await actorOf(req))));

router.get('/refunds', validate(refundListSchema), handle((req) => {
  const q = req.query as any;
  return RazorpayAdminService.listRefunds({ ...q, page: q.page ? Number(q.page) : undefined, limit: q.limit ? Number(q.limit) : undefined });
}));
router.post('/refunds/:refundId/retry', validate(refundActionSchema), handle(async (req) => {
  await audited(req, 'RAZORPAY_REFUND_RETRY', req.params.refundId);
  return RazorpayRefundService.retry(req.params.refundId, await actorOf(req), req.body.reason);
}));
router.post('/refunds/:refundId/void', validate(refundActionSchema), handle(async (req) => {
  await audited(req, 'RAZORPAY_REFUND_VOID', req.params.refundId);
  return RazorpayRefundService.void(req.params.refundId, await actorOf(req), req.body.reason);
}));

router.get('/automation', handle(() => readAutomationSettings()));
router.put('/automation', validate(automationSchema), handle(async (req) => {
  await audited(req, 'RAZORPAY_AUTOMATION_CHANGED', JSON.stringify(req.body.settings));
  return saveAutomationSettings(req.body.settings, await actorOf(req), req.body.reason);
}));
router.get('/automation/preview', handle(() => RazorpayAdminService.automationPreview()));
router.get('/automation/log', handle(() => RazorpayAdminService.automationLog()));

router.get('/:id', validate(z.object({ params: paymentParams })), handle((req) => RazorpayAdminService.detail(req.params.id)));
router.post('/:id/refresh', validate(z.object({ params: paymentParams })), handle(async (req) => RazorpayAdminService.refresh(req.params.id, await actorOf(req))));
router.post('/:id/refunds', validate(refundSchema), handle(async (req) => {
  const { amountPaise, full, reason: why, idempotencyKey, acknowledgeRisk } = req.body;
  await audited(req, 'RAZORPAY_REFUND_REQUESTED', `${req.params.id} ${full ? 'full' : amountPaise} key=${idempotencyKey}`);
  return RazorpayRefundService.create({ paymentId: req.params.id, amountPaise, full, reason: why, idempotencyKey, acknowledgeRisk, actor: await actorOf(req) });
}, 201));
router.post('/:id/release-refund', validate(releaseSchema), handle(async (req) => {
  await audited(req, 'RAZORPAY_CANCELLATION_REFUND_RELEASED', `${req.params.id} ${req.body.bookingRefundId}`);
  return RazorpayRefundService.releaseCancellationRefund(req.params.id, req.body.bookingRefundId, await actorOf(req), req.body.reason);
}));
router.post('/:id/retry-settlement', validate(withReason), handle(async (req) => {
  await audited(req, 'RAZORPAY_SETTLEMENT_RETRIED', req.params.id);
  return RazorpayAdminService.retrySettlement(req.params.id, await actorOf(req), req.body.reason);
}));
router.post('/:id/review', validate(withReason), handle(async (req) => RazorpayAdminService.review(req.params.id, await actorOf(req), req.body.reason)));
router.post('/:id/reopen', validate(withReason), handle(async (req) => RazorpayAdminService.reopen(req.params.id, await actorOf(req), req.body.reason)));

export default router;
