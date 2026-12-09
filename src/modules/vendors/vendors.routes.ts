import { Router } from 'express';
import { VendorsController } from './vendors.controller';
import { authenticate } from '../../middleware/auth.middleware';

const router = Router();

router.use(authenticate);

router.post('/', VendorsController.onboard);
router.get('/profile', VendorsController.getProfile);
router.patch('/profile', VendorsController.updateProfile);

// Admin route
router.get('/', VendorsController.listAllVendors);

export default router;
