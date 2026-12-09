import { Router } from 'express';
import { Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { ProviderCollectionService as collection } from './provider-collection.service';
import { BadRequestError } from '../../utils/errors';
const router = Router();
router.use(authenticate, restrictTo(Role.STAFF, Role.VENDOR));
router.post('/:kind/:bookingId', async (req, res) => {
  const data = await collection.prepare(req.user!.id, req.params.kind, req.params.bookingId, req.body.extraItems);
  res.json({ status: 'success', data });
});
for (const action of ['qr', 'verify', 'cash'] as const) {
  router.post(`/:kind/:bookingId/${action}`, async (req, res) => {
    const args = [req.user!.id, req.params.kind, req.params.bookingId] as const;
    if (action === 'cash' && (typeof req.body.expectedAmount !== 'number' || typeof req.body.itemsHash !== 'string')) {
      throw new BadRequestError('Refresh the collection before confirming cash.');
    }
    const data = action === 'qr' ? await collection.createQr(...args) : action === 'verify' ? await collection.verify(...args) :
      await collection.cash(...args, req.body.collectionId, req.body.expectedAmount, req.body.itemsHash, req.body.switchFromQr === true);
    res.json({ status: 'success', data });
  });
}
export default router;
