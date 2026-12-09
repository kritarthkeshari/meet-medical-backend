import { Response, Router } from 'express';
import { z } from 'zod';
import { LabCollectionMode, LabOrderStatus, Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { upload } from '../../middleware/upload.middleware';
import { validate } from '../../middleware/validate.middleware';
import { LAB_SLOTS, dateOnly, idParams, optionalText, patientFields } from '../../utils/storefront';
import { LabOrdersService } from './lab-orders.service';

const bookSchema = z.object({
  body: z.object({
    ...patientFields,
    testIds: z.array(z.string().uuid()).min(1, 'Add at least one test').max(30),
    collectionMode: z.nativeEnum(LabCollectionMode),
    address: optionalText(500),
    scheduledDate: dateOnly,
    timeSlot: z.enum(LAB_SLOTS),
    notes: optionalText(2000),
    promoCode: optionalText(40),
  }).refine((b) => b.collectionMode !== 'HOME' || (b.address?.length ?? 0) >= 10, {
    path: ['address'], message: 'Please enter the full address for home collection',
  }),
});

const router = Router();
const admin = [authenticate, restrictTo(Role.ADMIN)];
const patient = [authenticate, restrictTo(Role.PATIENT)];
const byId = validate(z.object({ params: idParams }));

function sendReport(res: Response, r: { url?: string; content?: Buffer; fileName: string }) {
  res.set('Cache-Control', 'private, no-store');
  if (r.url) {
    res.json({ status: 'success', data: { url: r.url } });
    return;
  }
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${r.fileName}"` });
  res.send(r.content);
}

router.post('/', ...patient, validate(bookSchema), async (req, res) => {
  res.status(201).json({ status: 'success', data: { order: await LabOrdersService.book(req.user!.id, req.body) } });
});
router.get('/mine', ...patient, async (req, res) => {
  res.json({ status: 'success', data: { orders: await LabOrdersService.mine(req.user!.id) } });
});
router.post('/mine/:id/cancel', ...patient, byId, async (req, res) => {
  await LabOrdersService.cancelMine(req.user!.id, req.params.id);
  res.json({ status: 'success', message: 'Booking cancelled.' });
});
router.get('/mine/:id/report', ...patient, byId, async (req, res) => {
  sendReport(res, await LabOrdersService.openReport(req.params.id, req.user!.id));
});

router.get('/admin', ...admin, validate(z.object({
  query: z.object({ status: z.nativeEnum(LabOrderStatus).optional(), date: dateOnly.optional() }).passthrough(),
})), async (req, res) => {
  res.json({ status: 'success', data: await LabOrdersService.list(req.query) });
});
router.patch('/admin/:id', ...admin, validate(z.object({
  params: idParams,
  body: z.object({
    status: z.nativeEnum(LabOrderStatus).optional(),
    phlebotomist: optionalText(120),
    isPaid: z.boolean().optional(),
  }),
})), async (req, res) => {
  res.json({ status: 'success', data: { item: await LabOrdersService.update(req.params.id, req.body) } });
});
// Multipart `file` (PDF), or a `url` to a report hosted elsewhere.
router.post('/admin/:id/report', ...admin, byId, upload.single('file'), validate(z.object({
  body: z.object({ url: z.string().trim().url().regex(/^https:\/\//i, 'Use an https link').max(2048).optional() }),
})), async (req, res) => {
  res.status(201).json({ status: 'success', data: { item: await LabOrdersService.attachReport(req.params.id, { file: req.file, url: req.body.url }) } });
});
router.get('/admin/:id/report', ...admin, byId, async (req, res) => {
  sendReport(res, await LabOrdersService.openReport(req.params.id));
});

export default router;
