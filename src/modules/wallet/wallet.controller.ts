import { Request, Response, NextFunction } from 'express';
import { WalletService } from './wallet.service';
import { logAudit } from '../../utils/logger';

export class WalletController {
  static async getMyWallet(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const walletDetails = await WalletService.getWalletDetails(req.user!.id);
      res.status(200).json({
        status: 'success',
        data: walletDetails,
      });
    } catch (error) {
      next(error);
    }
  }

  /** Wallet screen payload shared by every provider role. */
  static async getSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const summary = await WalletService.getSummary(req.user!.id);
      res.status(200).json({ status: 'success', data: summary });
    } catch (error) {
      next(error);
    }
  }

  static async updateBankDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await WalletService.updateBankDetails(req.user!.id, req.body);
      res.status(200).json({
        status: 'success',
        message: 'Bank details updated successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  static async getTransactions(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await WalletService.getTransactions(req.user!.id, {
        page: req.query.page ? Number(req.query.page) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        kind: typeof req.query.kind === 'string' ? req.query.kind : undefined,
      });
      res.status(200).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async getCollections(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await WalletService.getCollections(req.user!.id, {
        page: req.query.page ? Number(req.query.page) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
      res.status(200).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }
  static async withdraw(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { amount } = req.body;
      const transaction = await WalletService.requestWithdrawal(req.user!.id, amount);

      logAudit('WITHDRAWAL_REQUEST', req.user!.id, `Requested withdrawal of ${amount}. Tx ID: ${transaction.id}`, req.ip);

      res.status(201).json({
        status: 'success',
        message: 'Withdrawal request submitted successfully',
        data: { transaction },
      });
    } catch (error) {
      next(error);
    }
  }

  static async settlePayout(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { status } = req.body;
      const transaction = await WalletService.settleTransaction(req.user!.id, id, status);

      logAudit('PAYOUT_SETTLED', req.user!.id, `Settle payout transaction ${id} with status ${status}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: `Payout request successfully marked as ${status}`,
        data: { transaction },
      });
    } catch (error) {
      next(error);
    }
  }
}
