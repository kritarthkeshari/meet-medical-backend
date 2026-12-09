import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import prisma from '../../utils/prisma';
import { razorpay } from '../../utils/razorpay';
import { NotFoundError, BadRequestError, ForbiddenError } from '../../utils/errors';
import { logAudit } from '../../utils/logger';
import logger from '../../utils/logger';
import config from '../../config';
import { PaymentStatus } from '@prisma/client';
import { eventEmitter } from '../../utils/emitter';
import { syncBookingPayment } from '../../utils/booking-sync.util';

export class PaymentController {
  /**
   * Create a Razorpay Order for a specific booking.
   */
  static async createOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;

      // 1. Fetch booking
      const booking = await prisma.serviceBooking.findUnique({
        where: { id },
        include: {
          patient: true,
        },
      });

      if (!booking) {
        throw new NotFoundError('Booking not found.');
      }

      // 2. Validate patient ownership
      if (booking.patient.userId !== req.user!.id) {
        throw new ForbiddenError('You can only pay for your own service bookings.');
      }

      // 3. Ensure booking is not already paid
      if (booking.isPaid || booking.paymentStatus === PaymentStatus.PAID) {
        throw new BadRequestError('This booking is already paid.');
      }

      const amountInPaise = Math.round(Number(booking.amount) * 100);

      try {
        const order = await razorpay.orders.create({
          amount: amountInPaise,
          currency: 'INR',
          // Razorpay caps receipt at 40 chars; a bare UUID (36) fits, while
          // `receipt_<uuid>` (44) does not. Full id is preserved in notes below.
          receipt: booking.id,
          notes: {
            bookingId: booking.id,
            patientId: booking.patientId,
          },
        });

        // Save the order ID back to database
        await prisma.serviceBooking.update({
          where: { id: booking.id },
          data: { razorpayOrderId: order.id },
        });

        logAudit('PAYMENT_ORDER_CREATED', req.user!.id, `Created Razorpay Order ${order.id} for Booking ${booking.id}`, req.ip);

        res.status(201).json({
          status: 'success',
          data: {
            orderId: order.id,
            amount: order.amount,
            currency: order.currency,
            keyId: config.RAZORPAY_KEY_ID,
          },
        });
        return;
      } catch (err) {
        // Razorpay SDK rejects with { statusCode, error: { code, description } },
        // which has no `.message` — surface the real reason instead of "undefined".
        const rz = err as { error?: { description?: string; code?: string }; message?: string };
        const detail = rz?.error?.description || rz?.message || 'Unknown Razorpay error';
        logger.error(`Razorpay API Order creation failed: ${detail}`);
        throw new BadRequestError(`Failed to generate Razorpay checkout session: ${detail}`);
      }
    } catch (error) {
      next(error);
    }
  }

  /**
   * Verify signature sent by Razorpay client interface.
   */
  static async verifyPayment(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body;

      if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
        throw new BadRequestError('Missing payment verification credentials.');
      }

      // Verify the booking
      const booking = await prisma.serviceBooking.findUnique({
        where: { id },
      });

      if (!booking) {
        throw new NotFoundError('Booking not found.');
      }

      if (booking.razorpayOrderId !== razorpay_order_id) {
        throw new BadRequestError('Provided order ID does not match database record.');
      }

      // Check signature validation
      const generatedSignature = crypto
        .createHmac('sha256', config.RAZORPAY_KEY_SECRET || '')
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');

      if (generatedSignature !== razorpay_signature) {
        throw new BadRequestError('Invalid Razorpay signature. Integrity check failed.');
      }

      // Update payment status in database
      const updatedBooking = await prisma.serviceBooking.update({
        where: { id: booking.id },
        data: {
          isPaid: true,
          paymentStatus: PaymentStatus.PAID,
          razorpayPaymentId: razorpay_payment_id,
        },
      });

      await syncBookingPayment(booking.id, true, PaymentStatus.PAID, razorpay_payment_id);

      // Emit event for real-time dispatch
      eventEmitter.emit('booking_paid', updatedBooking);

      logAudit('PAYMENT_VERIFIED', req.user!.id, `Payment verified for Booking ${booking.id} | Tx: ${razorpay_payment_id}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: 'Payment verified successfully',
        data: { booking: updatedBooking },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Handle webhook alerts dispatched from Razorpay.
   */
  static async handleWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const signature = req.headers['x-razorpay-signature'] as string;

      if (!signature) {
        res.status(400).send('Missing webhook signature.');
        return;
      }

      const secret = config.RAZORPAY_WEBHOOK_SECRET || '';

      // Validate webhook signature in production
      if (secret) {
        const expectedSignature = crypto
          .createHmac('sha256', secret)
          .update(JSON.stringify(req.body))
          .digest('hex');

        if (expectedSignature !== signature) {
          logger.warn('Razorpay webhook signature validation failed.');
          res.status(400).send('Invalid signature.');
          return;
        }
      }

      const event = req.body.event;
      logger.info(`Received Razorpay webhook event: ${event}`);

      if (event === 'order.paid' || event === 'payment.captured') {
        const payload = req.body.payload.payment.entity;
        const orderId = payload.order_id;
        const paymentId = payload.id;

        const booking = await prisma.serviceBooking.findFirst({
          where: { razorpayOrderId: orderId },
        });

        if (booking) {
          if (!booking.isPaid) {
            const updatedBooking = await prisma.serviceBooking.update({
              where: { id: booking.id },
              data: {
                isPaid: true,
                paymentStatus: PaymentStatus.PAID,
                razorpayPaymentId: paymentId,
              },
            });

            await syncBookingPayment(booking.id, true, PaymentStatus.PAID, paymentId);
            
            eventEmitter.emit('booking_paid', updatedBooking);
            logger.info(`Webhook verified payment for Booking ${booking.id} | Order ${orderId}`);
          }
        } else {
          logger.warn(`Webhook order ${orderId} not found in database.`);
        }
      }

      res.status(200).json({ status: 'ok' });
    } catch (error) {
      next(error);
    }
  }
}
export default PaymentController;
