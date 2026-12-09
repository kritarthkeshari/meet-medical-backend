import { NextFunction, Request, Response, Router } from 'express';
import { validate } from '../../middleware/validate.middleware';
import { logAudit } from '../../utils/logger';
import { CareProgramService as C, CareActor } from './subscriptions.care.service';
import { CareRole } from './subscriptions.care.core';
import * as S from './subscriptions.care.schema';

/**
 * The care program routes for one audience. Mounted three times by
 * subscriptions.routes.ts, after that router's own authenticate/restrictTo:
 *
 *   PATIENT   /subscriptions/my/:id/members/:memberId/care...
 *   PROVIDER  /subscriptions/provider/subscriptions/:id/members/:memberId/care...
 *   ADMIN     /subscriptions/admin/subscriptions/:id/members/:memberId/care...
 *             (covered by the "subscriptions" admin grant: GET = READ,
 *             writes = WRITE, DELETE = the role's delete grant)
 *
 * Every response is the member's fresh care snapshot for `?date=` (default:
 * today in IST), so a client never has to stitch a partial update into stale
 * state. Responses are marked no-store: the server cache is authoritative.
 */
export function careRouter(role: CareRole) {
  const r = Router();

  const h =
    (fn: (actor: CareActor, req: Request, date: string | undefined) => Promise<unknown>, opts: { status?: number; audit?: (req: Request) => string } = {}) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const actor: CareActor = { role, userId: req.user!.id };
        const date = typeof req.query.date === 'string' ? req.query.date : undefined;
        const data = await fn(actor, req, date);
        if (opts.audit && role === 'ADMIN') logAudit('SUBSCRIPTION', req.user!.id, opts.audit(req), req.ip);
        res.set('Cache-Control', 'no-store');
        res.status(opts.status ?? 200).json({ status: 'success', data });
      } catch (error) {
        next(error);
      }
    };

  const base = '/:id/members/:memberId/care';
  const p = (req: Request) => [req.params.id, req.params.memberId] as const;

  r.get(base, validate(S.careSnapshotSchema), h((a, req, d) => C.snapshot(a, ...p(req), d)));

  r.post(`${base}/routine`, validate(S.routineCreateSchema), h((a, req, d) => C.createRoutine(a, ...p(req), req.body, d), { status: 201, audit: (req) => `Added routine item for member ${req.params.memberId}` }));
  r.post(`${base}/routine/reorder`, validate(S.routineReorderSchema), h((a, req, d) => C.reorderRoutine(a, ...p(req), req.body.ids, d)));
  r.patch(`${base}/routine/:itemId`, validate(S.routineUpdateSchema), h((a, req, d) => C.updateRoutine(a, ...p(req), req.params.itemId, req.body, d), { audit: (req) => `Updated routine item ${req.params.itemId}` }));
  r.delete(`${base}/routine/:itemId`, validate(S.routineItemSchema), h((a, req, d) => C.deleteRoutine(a, ...p(req), req.params.itemId, d), { audit: (req) => `Deleted routine item ${req.params.itemId}` }));
  r.post(`${base}/routine/:itemId/log`, validate(S.routineLogSchema), h((a, req, d) => C.logRoutine(a, ...p(req), req.params.itemId, req.body, d)));

  r.post(`${base}/medicines`, validate(S.medicineCreateSchema), h((a, req, d) => C.createMedicine(a, ...p(req), req.body, d), { status: 201, audit: (req) => `Added medicine ${req.body.name} for member ${req.params.memberId}` }));
  r.patch(`${base}/medicines/:medicineId`, validate(S.medicineUpdateSchema), h((a, req, d) => C.updateMedicine(a, ...p(req), req.params.medicineId, req.body, d), { audit: (req) => `Updated medicine ${req.params.medicineId}` }));
  r.delete(`${base}/medicines/:medicineId`, validate(S.medicineItemSchema), h((a, req, d) => C.deleteMedicine(a, ...p(req), req.params.medicineId, d), { audit: (req) => `Removed medicine ${req.params.medicineId}` }));
  r.post(`${base}/medicines/:medicineId/log`, validate(S.medicineLogSchema), h((a, req, d) => C.logDose(a, ...p(req), req.params.medicineId, req.body, d)));
  r.post(`${base}/medicines/:medicineId/refill`, validate(S.medicineRefillSchema), h((a, req, d) => C.refill(a, ...p(req), req.params.medicineId, req.body, d), { audit: (req) => `Refilled medicine ${req.params.medicineId}` }));

  r.post(`${base}/vitals`, validate(S.vitalsCreateSchema), h((a, req, d) => C.recordVitals(a, ...p(req), req.body, d), { status: 201 }));
  r.delete(`${base}/vitals/:readingId`, validate(S.vitalsItemSchema), h((a, req, d) => C.deleteVitals(a, ...p(req), req.params.readingId, d), { audit: (req) => `Deleted vitals reading ${req.params.readingId}` }));

  return r;
}
