import { Request, Response } from 'express';
import { PaymentsService } from './payments.service';
import logger from '../../utils/logger';

export class PaymentsController {
  static async cancelUnpaidService(req: Request, res: Response) {
    try {
      const bookingId = req.body?.bookingId;
      if (typeof bookingId !== 'string' || !bookingId) {
        return res.status(400).json({ success: false, message: 'bookingId is required' });
      }
      const result = await PaymentsService.cancelUnpaidService(bookingId, req.user!.id);
      return res.status(200).json({ success: true, data: result });
    } catch (error: any) {
      return res.status(error.statusCode || 503).json({ success: false,
        message: error.message || 'Payment state could not be verified. The booking remains pending.' });
    }
  }
  static async reconcile(req: Request, res: Response) {
    try {
      const { bookingId, bookingType } = req.params;
      const result = await PaymentsService.reconcile(bookingId, bookingType, req.user!.id);
      return res.status(200).json({ success: true, data: result });
    } catch (error: any) {
      return res.status(error.statusCode || 500).json({ success: false,
        message: error.statusCode ? error.message : 'Could not confirm payment. Please retry.' });
    }
  }
  static async createOrder(req: Request, res: Response) {
    try {
      const { bookingId, bookingType } = req.body;
      if (!bookingId || !bookingType) {
        return res.status(400).json({ success: false, message: 'bookingId and bookingType are required' });
      }

      const order = await PaymentsService.createOrder(bookingId, bookingType, req.user!.id);
      return res.status(200).json({ success: true, data: order });
    } catch (error: any) {
      logger.error(`Error creating Razorpay order: ${(error as Error).message}`);
      if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async verifyPayment(req: Request, res: Response) {
    try {
      const { bookingId, bookingType, razorpayOrderId, razorpayPaymentId, signature } = req.body;

      if (!bookingId || !bookingType || !razorpayOrderId || !razorpayPaymentId || !signature) {
        return res.status(400).json({ success: false, message: 'Missing required payment verification fields' });
      }

      const booking = await PaymentsService.verifyPayment(bookingId, bookingType, razorpayOrderId, razorpayPaymentId, signature, req.user!.id);
      return res.status(200).json({ success: true, data: booking, message: 'Payment verified successfully' });
    } catch (error: any) {
      logger.error(`Error verifying payment: ${(error as Error).message}`);
      if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async webhook(req: Request, res: Response) {
    try {
      const signature = req.headers['x-razorpay-signature'] as string;
      const rawBody = (req as any).rawBody;

      if (!rawBody) {
        logger.error('Webhook error: rawBody is missing on the request object. express.json verify function might not be configured properly.');
        return res.status(500).json({ status: 'error', message: 'Internal server configuration error' });
      }
      
      await PaymentsService.handleWebhook(req.body, signature, rawBody);
      return res.status(200).json({ status: 'ok' });
    } catch (error) {
      logger.error(`Webhook handling failed: ${(error as Error).message}`);
      // A transient database failure must be retried by Razorpay. Settlement is idempotent.
      if ((error as Error).name === 'BadRequestError') return res.status(400).json({ status: 'failed' });
      return res.status(500).json({ status: 'error' });
    }
  }

  static async getPaymentStatus(req: Request, res: Response) {
    try {
      const { bookingId } = req.params;
      const data = await PaymentsService.getPaymentStatus(bookingId, req.user!.id, req.user!.role);
      return res.status(200).json({ success: true, message: 'Payment details fetched successfully', data });
    } catch (error: any) {
      logger.error(`Error getting payment status: ${(error as Error).message}`);
      const statusCode = error.statusCode || 400;
      return res.status(statusCode).json({ success: false, message: error.message });
    }
  }

  static async completePayment(req: Request, res: Response) {
    try {
      const { bookingId } = req.params;
      const data = await PaymentsService.completePayment(bookingId, req.user!.id, req.user!.role);
      return res.status(200).json({ success: true, message: 'Payment completed successfully.', data });
    } catch (error: any) {
      logger.error(`Error completing payment: ${(error as Error).message}`);
      const statusCode = error.statusCode || 400;
      return res.status(statusCode).json({ success: false, message: error.message, data: { paymentStatus: 'PENDING' } });
    }
  }
}
