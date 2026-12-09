import { Request, Response, NextFunction } from 'express';
import { PatientWalletService } from './patient-wallet.service';
import { logAudit } from '../../utils/logger';

export class PatientWalletController {
  static async getWallet(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const wallet = await PatientWalletService.getBalance(req.user!.id);
      res.status(200).json({ status: 'success', data: wallet });
    } catch (error) {
      next(error);
    }
  }

  static async getSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const summary = await PatientWalletService.getSummary(req.user!.id);
      res.status(200).json({ status: 'success', data: summary });
    } catch (error) {
      next(error);
    }
  }

  static async getTransactions(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { page, limit, type, from, to } = req.query as Record<string, string | undefined>;
      const result = await PatientWalletService.listTransactions(req.user!.id, {
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        type,
        from,
        to,
      });
      res.status(200).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async redeem(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { amount, serviceType, bookingId, bookingValue } = req.body;
      const result = await PatientWalletService.redeem({
        userId: req.user!.id,
        amount,
        serviceType,
        bookingId,
        bookingValue,
      });

      logAudit(
        'WALLET_REDEEM',
        req.user!.id,
        `Applied ${result.appliedAmount} from wallet to ${serviceType ?? 'a booking'}`,
        req.ip
      );

      res.status(200).json({
        status: 'success',
        message: 'Wallet balance applied.',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  /// Puts back a redemption whose booking never got created.
  static async reverseRedemption(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { reference, reason } = req.body;
      const result = await PatientWalletService.reverseOwnRedemption({
        userId: req.user!.id,
        reference,
        reason,
      });

      logAudit(
        'WALLET_REDEEM_REVERSED',
        req.user!.id,
        `Reversed unspent redemption ${reference}`,
        req.ip
      );

      res.status(200).json({ status: 'success', message: result.message, data: result });
    } catch (error) {
      next(error);
    }
  }

  static async createTopupOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const order = await PatientWalletService.createTopupOrder({
        userId: req.user!.id,
        amount: req.body.amount,
      });
      res.status(200).json({ status: 'success', data: order });
    } catch (error) {
      next(error);
    }
  }

  static async verifyTopup(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { orderId, paymentId, signature } = req.body;
      const result = await PatientWalletService.settleTopup({ orderId, paymentId, signature });

      logAudit(
        'WALLET_TOPUP',
        req.user!.id,
        `Added ${result.amount} to wallet (order ${orderId})`,
        req.ip
      );

      res.status(200).json({
        status: 'success',
        message: `${result.amount} added to your wallet.`,
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  /** The user closed the payment sheet — retire the pending row. */
  static async cancelTopup(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await PatientWalletService.failTopup(req.body.orderId, req.body.reason);
      res.status(200).json({ status: 'success', message: 'Top-up cancelled.' });
    } catch (error) {
      next(error);
    }
  }

  static async withdraw(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { amount, note } = req.body;
      const result = await PatientWalletService.requestWithdrawal({
        userId: req.user!.id,
        amount,
        note,
      });

      logAudit('WALLET_WITHDRAW_REQUEST', req.user!.id, `Requested withdrawal of ${amount}`, req.ip);

      res.status(200).json({ status: 'success', message: result.message, data: result });
    } catch (error) {
      next(error);
    }
  }
}
