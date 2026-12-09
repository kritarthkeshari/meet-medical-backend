import { NextFunction, Request, Response, Router } from 'express';
import { StaffType } from '@prisma/client';
import { z } from 'zod';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import * as service from './provider-map.service';

/**
 * "Where is Provider" — admin only. Provider positions are personal data; the
 * live stream is gated the same way in the hub.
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

const typesParam = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(',').filter(Boolean) : undefined))
  .pipe(z.array(z.nativeEnum(StaffType)).optional());

const snapshotSchema = z.object({
  query: z.object({ scope: z.enum(['active', 'all']).optional(), types: typesParam }),
});

const rowsSchema = z.object({
  query: z.object({
    ids: z
      .string()
      .transform((v) => v.split(',').filter(Boolean))
      .pipe(z.array(z.string().uuid()).min(1).max(200)),
  }),
});

const detailSchema = z.object({ params: z.object({ userId: z.string().uuid() }) });

router.get(
  '/snapshot',
  validate(snapshotSchema),
  handle(async (req, res) => {
    // Already parsed by `validate`: types is an array of staff types.
    const q = req.query as unknown as { scope?: 'active' | 'all'; types?: StaffType[] };
    res.status(200).json({ status: 'success', data: await service.snapshot({ scope: q.scope, types: q.types }) });
  }),
);

router.get(
  '/summary',
  handle(async (_req, res) => {
    res.status(200).json({ status: 'success', data: await service.summary() });
  }),
);

router.get(
  '/providers',
  validate(rowsSchema),
  handle(async (req, res) => {
    const ids = (req.query as unknown as { ids: string[] }).ids;
    res.status(200).json({ status: 'success', data: await service.rowsFor(ids) });
  }),
);

router.get(
  '/providers/:userId',
  validate(detailSchema),
  handle(async (req, res) => {
    res.status(200).json({ status: 'success', data: await service.detail(req.params.userId) });
  }),
);

export default router;
