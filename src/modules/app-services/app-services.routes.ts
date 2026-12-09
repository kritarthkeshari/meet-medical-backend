import { Router } from 'express';
import { AppServicesController } from './app-services.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';

const router = Router();

// Public route for app
router.get('/', AppServicesController.getAll);
router.get('/instant-booking', AppServicesController.getInstantBooking);
router.get('/search', AppServicesController.search);

// Admin routes
router.use(authenticate);
router.use(restrictTo('ADMIN'));

router.get('/instant-booking/admin', AppServicesController.getInstantBookingAdmin);
router.put('/instant-booking', AppServicesController.saveInstantBooking);

router.post('/', AppServicesController.create);
router.patch('/:id', AppServicesController.update);
router.delete('/:id', AppServicesController.remove);

export default router;
