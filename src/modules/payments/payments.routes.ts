import { Router } from 'express';
import { PaymentsController } from './payments.controller';
import { authenticate } from '../../middleware/auth.middleware';

const router = Router();

// Webhook doesn't need our JWT auth
router.post('/webhook', PaymentsController.webhook);

// Patient initiates and verifies payment
router.use(authenticate);
router.post('/create-order', PaymentsController.createOrder);
router.post('/verify', PaymentsController.verifyPayment);
router.get('/reconcile/:bookingType/:bookingId', PaymentsController.reconcile);
router.post('/cancel-unpaid-service', PaymentsController.cancelUnpaidService);

export default router;
