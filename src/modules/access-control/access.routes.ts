import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { rateLimit } from 'express-rate-limit';
import { unlockOwnPasswordReset, resetOwnPassword } from './password-reset.service';
import { Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import * as access from './access.service';
import { createMemberBody } from './member.schema';
import { activitySummary, listActivity } from './activity.service';

/**
 * Roles & team for the admin panel. ADMIN only: no role can grant this area
 * (it has no rule in modules.ts, so team members are refused).
 */
const router = Router();
router.use(authenticate, restrictTo(Role.ADMIN));

const send = (fn: (req: Request) => Promise<unknown> | unknown, status = 200) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await fn(req);
      res.status(status).json({ status: 'success', data: data ?? null });
    } catch (error) {
      next(error);
    }
  };

const passwordResetLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, keyGenerator: (req) => req.user!.id,
  standardHeaders: 'draft-7', legacyHeaders: false,
  message: { status: 'error', message: 'Too many password-reset attempts. Try again later.' } });
router.post('/me/password/unlock', passwordResetLimit, validate(z.object({ body: z.object({ unlockPassword: z.string().min(1, 'Enter the unlock password.') }) })),
  send((req) => unlockOwnPasswordReset(req.user!.id, req.body.unlockPassword)));
router.post('/me/password/reset', passwordResetLimit, validate(z.object({ body: z.object({ unlockToken: z.string().min(1).max(2048), password: z.string().min(1, 'Enter a new login password.').refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Login password must fit within 72 bytes.') }) })),
  send((req) => resetOwnPassword(req.user!.id, req.body)));

const level = z.enum(['NONE', 'READ', 'WRITE']);
const permissions = z.record(z.string(), level);
const id = z.object({ id: z.string().uuid() });
// Deleting is its own grant. A blank daily limit (null) means no limit.
const canDelete = z.boolean().optional();
const dailyDeleteLimit = z.number().int().min(1, 'Daily deletion limit must be at least 1, or blank for no limit.').max(10000).nullish();
const password = z.string().min(8, 'Password must be at least 8 characters.').max(128);

router.get('/catalogue', send(() => access.catalogue()));

router.get('/portals', send(() => access.listPortals()));
router.post('/portals', validate(z.object({ body: z.object({ subdomain: z.string().trim().min(1).max(253) }) })),
  send((req) => access.registerPortal(req.user!.id, req.body), 201));

router.get('/roles', send(() => access.listRoles()));
router.post('/roles', validate(z.object({ body: z.object({
  name: z.string(), description: z.string().max(300).nullish(), permissions, loginDomains: z.array(z.string()).min(1).max(20),
  canDelete, dailyDeleteLimit,
}) })), send((req) => access.createRole(req.user!.id, req.body), 201));
router.patch('/roles/:id', validate(z.object({ params: id, body: z.object({
  name: z.string().optional(), description: z.string().max(300).nullish(), permissions: permissions.optional(), loginDomains: z.array(z.string()).min(1).max(20).optional(),
  canDelete, dailyDeleteLimit,
}) })), send((req) => access.updateRole(req.user!.id, req.params.id, req.body)));
router.post('/roles/:id/reset', validate(z.object({ params: id })), send((req) => access.resetRole(req.user!.id, req.params.id)));
router.delete('/roles/:id', validate(z.object({ params: id })), send((req) => access.deleteRole(req.user!.id, req.params.id)));

router.get('/members', send(() => access.listMembers()));
// Live check for the add/edit forms: is this email / mobile number free?
router.get('/members/availability', validate(z.object({ query: z.object({
  email: z.string().trim().max(200).optional(),
  phone: z.string().trim().max(20).optional(),
  exceptId: z.string().uuid().optional(),
}) })), send((req) => access.checkAvailability(req.query as { email?: string; phone?: string; exceptId?: string })));
router.get('/members/:id', validate(z.object({ params: id })), send((req) => access.getMember(req.params.id)));

// Admin activity: sign-ins, changes and refused attempts. Newest first, paged by `before`.
const activityQuery = z.object({
  userId: z.string().uuid().optional(),
  type: z.enum(['LOGIN', 'ACTION', 'DENIED']).optional(),
  module: z.string().max(40).optional(),
  before: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
router.get('/activity', validate(z.object({ query: activityQuery })), send((req) => listActivity(req.query as z.infer<typeof activityQuery>)));
router.get('/activity/summary', send(() => activitySummary()));
router.post('/members', validate(z.object({ body: createMemberBody })), send((req) => access.createMember(req.user!.id, req.body), 201));
router.patch('/members/:id', validate(z.object({ params: id, body: z.object({
  name: z.string().trim().min(2).max(80).optional(),
  email: z.string().trim().email().optional(),
  accessRoleId: z.string().uuid().optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  password: password.optional(),
}) })), send((req) => access.updateMember(req.user!.id, req.params.id, req.body)));

export default router;
