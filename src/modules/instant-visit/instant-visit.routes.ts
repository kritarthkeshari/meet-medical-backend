import { NextFunction, Request, Response, Router } from 'express';
import { Prisma, Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import prisma from '../../utils/prisma';
import { NotFoundError } from '../../utils/errors';
import { DoctorBusyError, InstantVisitService } from './instant-visit.service';
import { instantAvailability, quoteInstantVisit, quoteZone } from './instant-visit.pricing';
import { InstantVisitZones } from './instant-visit.zones';
import {
  adminListSchema, assignSchema, broadcastSchema, cancelSchema, revokeBroadcastSchema, createChargeSchema,
  createInstantVisitSchema, createZoneSchema, doctorsSchema, quoteSchema,
  updateChargeSchema, updateZoneSchema, visitIdSchema, zoneQuoteSchema,
} from './instant-visit.schema';

type Handler = (req: Request) => Promise<unknown>;
const send = (handler: Handler, status = 200) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try { res.status(status).json({ status: 'success', data: await handler(req) }); }
    catch (error) {
      // A busy doctor is a question for admin, not a failure: say which visit.
      if (error instanceof DoctorBusyError) {
        res.status(409).json({ status: 'error', message: error.message,
          errors: { code: 'DOCTOR_BUSY', doctorName: error.doctorName, activeVisit: error.activeVisit } });
        return;
      }
      next(error);
    }
  };

// ─── Patient: /api/v1/instant-visits ─────────────────────────────────────────
export const patientInstantVisitRoutes = Router();
// Public: the app checks an address before the patient signs in or books.
// Says only whether there is a zone and its price — never anything about visits.
patientInstantVisitRoutes.get('/availability', validate(quoteSchema),
  send((req) => instantAvailability(Number(req.query.lat), Number(req.query.lng))));
patientInstantVisitRoutes.use(authenticate, restrictTo(Role.PATIENT));
patientInstantVisitRoutes.get('/quote', validate(quoteSchema),
  send((req) => InstantVisitService.quote(Number(req.query.lat), Number(req.query.lng))));
patientInstantVisitRoutes.post('/', validate(createInstantVisitSchema),
  send((req) => InstantVisitService.create(req.user!.id, req.body), 201));
patientInstantVisitRoutes.get('/', send((req) => InstantVisitService.listForPatient(req.user!.id)));
patientInstantVisitRoutes.get('/:id', validate(visitIdSchema),
  send((req) => InstantVisitService.getForPatient(req.user!.id, req.params.id)));
patientInstantVisitRoutes.post('/:id/cancel', validate(cancelSchema),
  send((req) => InstantVisitService.cancel({ userId: req.user!.id, role: Role.PATIENT }, req.params.id, req.body.reason)));

// ─── Doctor: /api/v1/partner/doctor/instant-visits ───────────────────────────
export const doctorInstantVisitRoutes = Router();
doctorInstantVisitRoutes.use(authenticate, restrictTo(Role.STAFF));
doctorInstantVisitRoutes.get('/', send((req) => InstantVisitService.openForDoctor(req.user!.id)));
doctorInstantVisitRoutes.get('/:id', validate(visitIdSchema),
  send((req) => InstantVisitService.offerDetail(req.user!.id, req.params.id)));
doctorInstantVisitRoutes.post('/:id/accept', validate(visitIdSchema),
  send((req) => InstantVisitService.accept(req.user!.id, req.params.id)));
doctorInstantVisitRoutes.post('/:id/decline', validate(visitIdSchema),
  send((req) => InstantVisitService.decline(req.user!.id, req.params.id)));

// ─── Admin: /api/v1/admin/instant-visits ─────────────────────────────────────
export const adminInstantVisitRoutes = Router();
adminInstantVisitRoutes.use(authenticate, restrictTo(Role.ADMIN));

// Pricing: zones and extra charges. Registered before '/:id' routes.
adminInstantVisitRoutes.get('/zones', send(() => InstantVisitZones.list()));
adminInstantVisitRoutes.get('/locations', send(() => InstantVisitZones.locations()));
adminInstantVisitRoutes.post('/zones', validate(createZoneSchema),
  send((req) => InstantVisitZones.create(req.body), 201));
adminInstantVisitRoutes.patch('/zones/:id', validate(updateZoneSchema),
  send((req) => InstantVisitZones.update(req.params.id, req.body)));
adminInstantVisitRoutes.delete('/zones/:id', validate(visitIdSchema),
  send((req) => InstantVisitZones.remove(req.params.id)));

adminInstantVisitRoutes.get('/charges', send(() => prisma.instantVisitCharge.findMany({
  orderBy: [{ zoneId: 'asc' }, { createdAt: 'asc' }],
  include: { zone: { select: { id: true, name: true, city: true } } },
})));
adminInstantVisitRoutes.post('/charges', validate(createChargeSchema), send(async (req) => {
  if (req.body.zoneId) await findOr404(prisma.instantVisitZone.findUnique({ where: { id: req.body.zoneId } }), 'Zone');
  return prisma.instantVisitCharge.create({ data: req.body });
}, 201));
adminInstantVisitRoutes.patch('/charges/:id', validate(updateChargeSchema), send(async (req) => {
  await findOr404(prisma.instantVisitCharge.findUnique({ where: { id: req.params.id } }), 'Charge');
  if (req.body.zoneId) await findOr404(prisma.instantVisitZone.findUnique({ where: { id: req.body.zoneId } }), 'Zone');
  return prisma.instantVisitCharge.update({ where: { id: req.params.id }, data: req.body });
}));
adminInstantVisitRoutes.delete('/charges/:id', validate(visitIdSchema), send(async (req) => {
  await findOr404(prisma.instantVisitCharge.findUnique({ where: { id: req.params.id } }), 'Charge');
  await prisma.instantVisitCharge.delete({ where: { id: req.params.id } });
  return { deleted: true };
}));

// The price in one zone, now or at another time of day.
adminInstantVisitRoutes.get('/zones/:id/quote', validate(zoneQuoteSchema),
  send((req) => quoteZone(req.params.id, req.query.at ? new Date(String(req.query.at)) : new Date())));

// What a patient at a point would be charged right now, for checking a setup.
adminInstantVisitRoutes.get('/quote', validate(quoteSchema),
  send((req) => quoteInstantVisit(Number(req.query.lat), Number(req.query.lng))));

// Dispatch.
adminInstantVisitRoutes.get('/', validate(adminListSchema), send((req) => InstantVisitService.adminList({
  status: req.query.status as any,
  q: req.query.q as string | undefined,
  zoneId: req.query.zoneId as string | undefined,
  payment: req.query.payment as any,
  from: req.query.from ? new Date(String(req.query.from)) : undefined,
  to: req.query.to ? new Date(String(req.query.to)) : undefined,
  page: req.query.page ? Number(req.query.page) : undefined,
  limit: req.query.limit ? Number(req.query.limit) : undefined,
})));
adminInstantVisitRoutes.get('/:id', validate(visitIdSchema),
  send((req) => InstantVisitService.adminDetail(req.params.id)));
adminInstantVisitRoutes.get('/:id/doctors', validate(doctorsSchema),
  send((req) => InstantVisitService.listDoctors(req.params.id, req.query.q as string | undefined)));
adminInstantVisitRoutes.post('/:id/withdraw-broadcast', validate(visitIdSchema),
  send((req) => InstantVisitService.withdrawBroadcast(req.user!.id, req.params.id)));
adminInstantVisitRoutes.post('/:id/revoke-and-broadcast', validate(revokeBroadcastSchema),
  send((req) => InstantVisitService.revokeAndBroadcast(req.user!.id, req.params.id, Number(req.body.radiusKm), req.body.reason)));
adminInstantVisitRoutes.post('/:id/unassign', validate(cancelSchema),
  send((req) => InstantVisitService.unassign(req.user!.id, req.params.id, req.body.reason)));
adminInstantVisitRoutes.post('/:id/assign', validate(assignSchema),
  send((req) => InstantVisitService.assign(req.user!.id, req.params.id, req.body.staffId, req.body.confirmBusy)));
adminInstantVisitRoutes.post('/:id/reassign', validate(assignSchema),
  send((req) => InstantVisitService.reassign(req.user!.id, req.params.id, req.body.staffId, req.body.confirmBusy)));
adminInstantVisitRoutes.post('/:id/broadcast', validate(broadcastSchema),
  send((req) => InstantVisitService.broadcast(req.user!.id, req.params.id, Number(req.body.radiusKm))));
adminInstantVisitRoutes.post('/:id/cancel', validate(cancelSchema),
  send((req) => InstantVisitService.cancel({ userId: req.user!.id, role: Role.ADMIN }, req.params.id, req.body.reason)));

async function findOr404<T>(query: Prisma.PrismaPromise<T | null> | Promise<T | null>, what: string): Promise<T> {
  const found = await query;
  if (!found) throw new NotFoundError(`${what} not found.`);
  return found;
}
