import { Router } from 'express';
import { CouponsController } from './coupons.controller';
import { authenticate, optionalAuth, restrictTo } from '../../middleware/auth.middleware';

const router = Router();

// ── Public ───────────────────────────────────────────────────────────────────
// Anonymous visitors see public coupons; signed-in users also see their own offers.
router.get('/', optionalAuth, CouponsController.listActive);
router.post('/validate', optionalAuth, CouponsController.validate);

// ── Authenticated user ───────────────────────────────────────────────────────
// Redemption writes an audit row tied to a user, so it stays behind auth.
router.post('/redeem', authenticate, CouponsController.redeem);
router.get('/exclusive', authenticate, restrictTo('PATIENT'), CouponsController.listExclusive);

// ── Admin management ─────────────────────────────────────────────────────────
router.get('/admin', authenticate, restrictTo('ADMIN'), CouponsController.list);
router.post('/admin', authenticate, restrictTo('ADMIN'), CouponsController.create);
router.patch('/admin/:id', authenticate, restrictTo('ADMIN'), CouponsController.update);
router.delete('/admin/:id', authenticate, restrictTo('ADMIN'), CouponsController.remove);

export default router;
