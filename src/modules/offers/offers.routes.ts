import { Router } from 'express';
import { z } from 'zod';
import { CouponDiscountType, OfferScope, Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { dateOnly, idParams, imageField, moneyField, optionalText } from '../../utils/storefront';
import { OffersService } from './offers.service';

const fields = z.object({
  title: z.string().trim().min(1, 'Title is required').max(160),
  description: z.string().trim().min(1, 'Description is required').max(1000),
  bannerImage: imageField,
  promoCode: z.string().trim().toUpperCase().max(40).regex(/^[A-Z0-9_-]*$/, 'Use letters, numbers, underscores or hyphens')
    .nullable().transform((v) => v || null).optional(),
  discountType: z.nativeEnum(CouponDiscountType),
  discountValue: moneyField,
  applicableOn: z.nativeEnum(OfferScope),
  validFrom: dateOnly,
  validUntil: dateOnly,
  terms: optionalText(4000),
  isActive: z.boolean().optional(),
});

const router = Router();
const admin = [authenticate, restrictTo(Role.ADMIN)];

router.get('/', async (_req, res) => {
  res.json({ status: 'success', data: { offers: await OffersService.listActive() } });
});
router.post('/validate', validate(z.object({
  body: z.object({ code: z.string().trim().min(1).max(40), scope: z.nativeEnum(OfferScope), amount: moneyField }),
})), async (req, res) => {
  res.json({ status: 'success', data: await OffersService.price(req.body.code, req.body.scope, req.body.amount) });
});

router.get('/admin', ...admin, async (_req, res) => {
  res.json({ status: 'success', data: { items: await OffersService.listAll() } });
});
router.post('/admin', ...admin, validate(z.object({ body: fields })), async (req, res) => {
  res.status(201).json({ status: 'success', data: { item: await OffersService.create(req.body) } });
});
router.patch('/admin/:id', ...admin, validate(z.object({ params: idParams, body: fields.partial() })), async (req, res) => {
  res.json({ status: 'success', data: { item: await OffersService.update(req.params.id, req.body) } });
});
router.delete('/admin/:id', ...admin, validate(z.object({ params: idParams })), async (req, res) => {
  await OffersService.remove(req.params.id);
  res.json({ status: 'success', message: 'Offer deleted.' });
});

export default router;
