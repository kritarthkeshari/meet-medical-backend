import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { authenticate, authenticateAccountOwner, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { myDeletionRequests, submitDeletionRequest, cancelDeletionRequest, listDeletionRequests, updateDeletionRequest } from './account-deletion.service';
const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };
const params = z.object({ id: z.string().uuid() });
export const accountDeletionRoutes = Router();
accountDeletionRoutes.use(authenticateAccountOwner, restrictTo('PATIENT','STAFF','VENDOR'));
accountDeletionRoutes.get('/', handle(async (req,res) => res.json({ status: 'success', data: await myDeletionRequests(req.user!.id) })));
accountDeletionRoutes.post('/', validate(z.object({ body: z.object({ reason: z.string().trim().max(1000).optional(), acknowledged: z.literal(true) }).strict() })), handle(async (req,res) => res.status(201).json({ status: 'success', data: await submitDeletionRequest(req.user!.id, req.body.reason) })));
accountDeletionRoutes.post('/:id/cancel', validate(z.object({ params, body: z.object({ version: z.number().int().positive() }).strict() })), handle(async (req,res) => res.json({ status: 'success', data: await cancelDeletionRequest(req.user!.id, req.params.id, req.body.version) })));
export const adminDeletionRoutes = Router();
adminDeletionRoutes.use(authenticate, restrictTo('ADMIN'));
adminDeletionRoutes.get('/', validate(z.object({ query: z.object({ page: z.coerce.number().int().min(1).max(1000000).default(1), limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['ALL','PENDING','IN_REVIEW','COMPLETED','REJECTED','CANCELLED']).default('PENDING'), search: z.string().trim().max(100).optional() }) })), handle(async (req,res) => res.json({ status: 'success', data: await listDeletionRequests(req.query as any) })));
adminDeletionRoutes.post('/:id/review', validate(z.object({ params, body: z.object({ status: z.enum(['IN_REVIEW','REJECTED','COMPLETED']), version: z.number().int().positive(), outcome: z.string().trim().min(10).max(2000), retainedData: z.string().trim().max(2000).optional(), processingConfirmed: z.boolean().optional() }).strict() })), handle(async (req,res) => res.json({ status: 'success', data: await updateDeletionRequest(req.params.id, req.user!.id, req.body) })));
