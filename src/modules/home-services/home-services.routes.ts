import { Router } from 'express';
import { z } from 'zod';
import { HomeServiceRequestStatus, Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { TIME_SLOTS, dateOnly, idParams, imageField, moneyField, optionalText, patientFields, textList } from '../../utils/storefront';
import { HomeServicesService } from './home-services.service';

const fields = z.object({
  name: z.string().trim().min(1, 'Service name is required').max(120),
  slug: z.string().trim().max(120).nullish(),
  shortDescription: z.string().trim().min(1, 'Short description is required').max(300),
  fullDescription: optionalText(5000),
  image: imageField,
  startingPrice: moneyField,
  pricingUnit: z.string().trim().min(1).max(40),
  keyBenefits: textList.optional(),
  availabilityHours: optionalText(120),
  isActive: z.boolean().optional(),
  displayOrder: z.coerce.number().int().optional(),
});

const router = Router();
const admin = [authenticate, restrictTo(Role.ADMIN)];
const patient = [authenticate, restrictTo(Role.PATIENT)];
const byId = validate(z.object({ params: idParams }));

router.get('/', async (_req, res) => {
  res.json({ status: 'success', data: { services: await HomeServicesService.listActive() } });
});

router.post('/requests', ...patient, validate(z.object({
  body: z.object({
    ...patientFields,
    serviceId: z.string().uuid(),
    scheduledDate: dateOnly,
    timeSlot: z.enum(TIME_SLOTS),
    address: z.string().trim().min(10, 'Please enter the full address').max(500),
    medicalNotes: optionalText(2000),
    promoCode: optionalText(40),
  }),
})), async (req, res) => {
  res.status(201).json({ status: 'success', data: { request: await HomeServicesService.book(req.user!.id, req.body) } });
});
router.get('/requests/mine', ...patient, async (req, res) => {
  res.json({ status: 'success', data: { requests: await HomeServicesService.mine(req.user!.id) } });
});
router.post('/requests/:id/cancel', ...patient, byId, async (req, res) => {
  await HomeServicesService.cancelMine(req.user!.id, req.params.id);
  res.json({ status: 'success', message: 'Request cancelled.' });
});

router.get('/admin/requests', ...admin, validate(z.object({
  query: z.object({ status: z.nativeEnum(HomeServiceRequestStatus).optional(), date: dateOnly.optional() }).passthrough(),
})), async (req, res) => {
  res.json({ status: 'success', data: await HomeServicesService.listRequests(req.query) });
});
router.patch('/admin/requests/:id', ...admin, validate(z.object({
  params: idParams,
  body: z.object({ status: z.nativeEnum(HomeServiceRequestStatus).optional(), assignedTo: optionalText(120) }),
})), async (req, res) => {
  res.json({ status: 'success', data: { item: await HomeServicesService.updateRequest(req.params.id, req.body) } });
});

router.get('/admin', ...admin, async (_req, res) => {
  res.json({ status: 'success', data: { items: await HomeServicesService.listAll() } });
});
router.post('/admin', ...admin, validate(z.object({ body: fields })), async (req, res) => {
  res.status(201).json({ status: 'success', data: { item: await HomeServicesService.create(req.body) } });
});
router.patch('/admin/:id', ...admin, validate(z.object({ params: idParams, body: fields.partial() })), async (req, res) => {
  res.json({ status: 'success', data: { item: await HomeServicesService.update(req.params.id, req.body) } });
});
router.delete('/admin/:id', ...admin, byId, async (req, res) => {
  await HomeServicesService.remove(req.params.id);
  res.json({ status: 'success', message: 'Home service deleted.' });
});

export default router;
