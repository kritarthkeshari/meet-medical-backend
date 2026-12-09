import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { listProviderRequests, getProviderRequest, reviewProviderRequest } from './provider-requests.service';

export const requestListSchema = z.object({ query: z.object({
  page: z.coerce.number().int().min(1).max(1000000).default(1), limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['ALL','PENDING','APPROVED','REJECTED','SUPERSEDED']).default('PENDING'),
  kind: z.enum(['REGISTRATION','PROFILE_COMPLETION']).optional(),
  role: z.enum(['DOCTOR','NURSE','PHYSIOTHERAPIST','CARETAKER']).optional(), search: z.string().trim().max(100).optional(),
}) });
const params = z.object({ id: z.string().uuid() });
export const requestReviewSchema = z.object({ params, body: z.object({ decision: z.enum(['APPROVED','REJECTED']),
  reviewNote: z.string().trim().max(1000).optional(), profileVersion: z.string().datetime() }).strict()
  .refine(b => b.decision !== 'REJECTED' || (b.reviewNote?.length ?? 0) >= 3, 'Give a rejection reason.') });
const router = Router();
router.use(authenticate, restrictTo('ADMIN'));
const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };
router.get('/', validate(requestListSchema), handle(async (req, res) => res.json({ status: 'success', data: await listProviderRequests(req.query as unknown as z.infer<typeof requestListSchema>['query']) })));
router.get('/:id', validate(z.object({ params })), handle(async (req, res) => res.json({ status: 'success', data: await getProviderRequest(req.params.id) })));
router.post('/:id/review', validate(requestReviewSchema), handle(async (req, res) => res.json({ status: 'success', data: await reviewProviderRequest(req.params.id, req.user!.id, req.body) })));
export default router;
