import { Request, Response, NextFunction } from 'express';
import {
  PatientWalletBucket,
  PatientWalletTxnStatus,
  PatientWalletTxnType,
} from '@prisma/client';
import { PatientWalletAdminService } from './patient-wallet.admin.service';
import { PatientWalletAnalyticsService } from './patient-wallet.analytics.service';
import { logAudit } from '../../utils/logger';

export class PatientWalletAdminController {
  static async getStats(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(200).json({
        status: 'success',
        data: await PatientWalletAdminService.getStats(),
      });
    } catch (error) {
      next(error);
    }
  }

  static async listWallets(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { page, limit, search, hasBalance, sortBy, sortDir, minBalance, pendingWithdrawal } =
        req.query as Record<string, string | undefined>;
      const data = await PatientWalletAdminService.listWallets({
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        search,
        hasBalance: hasBalance === 'true',
        pendingWithdrawal: pendingWithdrawal === 'true',
        minBalance: minBalance ? Number(minBalance) : undefined,
        sortBy: sortBy as 'balance' | 'available' | 'earned' | 'spent' | 'recent' | undefined,
        sortDir: sortDir as 'asc' | 'desc' | undefined,
      });
      res.status(200).json({ status: 'success', data });
    } catch (error) {
      next(error);
    }
  }

  static async getWallet(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { page, limit } = req.query as Record<string, string | undefined>;
      const data = await PatientWalletAdminService.getWallet(req.params.userId, {
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
      });
      res.status(200).json({ status: 'success', data });
    } catch (error) {
      next(error);
    }
  }

  static async listTransactions(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { page, limit, userId, type, status, direction, search, from, to } =
        req.query as Record<string, string | undefined>;

      const data = await PatientWalletAdminService.listTransactions({
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        userId,
        type: type as PatientWalletTxnType | undefined,
        status: status as PatientWalletTxnStatus | undefined,
        direction: direction as 'CREDIT' | 'DEBIT' | undefined,
        search,
        from,
        to,
      });
      res.status(200).json({ status: 'success', data });
    } catch (error) {
      next(error);
    }
  }

  /// Money movement over a date range, for the overview charts.
  static async overview(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { from, to } = req.query as Record<string, string | undefined>;
      res.status(200).json({
        status: 'success',
        data: await PatientWalletAnalyticsService.getOverview({ from, to }),
      });
    } catch (error) {
      next(error);
    }
  }

  /// One customer's wallet in depth, including the patterns worth a look.
  static async userAnalytics(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(200).json({
        status: 'success',
        data: await PatientWalletAnalyticsService.getUserAnalytics(req.params.userId),
      });
    } catch (error) {
      next(error);
    }
  }

  /// The filtered ledger as a CSV download.
  static async exportCsv(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { userId, type, status, direction, from, to, limit } = req.query as Record<
        string,
        string | undefined
      >;
      const result = await PatientWalletAnalyticsService.exportTransactions({
        userId,
        type: type as never,
        status: status as never,
        direction: direction as 'CREDIT' | 'DEBIT' | undefined,
        from,
        to,
        limit: limit ? Number(limit) : undefined,
      });

      logAudit(
        'WALLET_EXPORT',
        req.user!.id,
        `Exported ${result.rowCount} wallet transactions`,
        req.ip
      );

      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="wallet-transactions-${stamp}.csv"`
      );
      res.status(200).send(result.csv);
    } catch (error) {
      next(error);
    }
  }

  /// Credits many wallets under one reason — a campaign, or an outage apology.
  static async bulkCredit(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { userIds, amount, reason, bucket, batchId } = req.body;
      const result = await PatientWalletAdminService.creditManyByAdmin({
        adminId: req.user!.id,
        userIds,
        amount,
        reason,
        bucket,
        batchId,
      });

      logAudit(
        'WALLET_ADMIN_BULK_CREDIT',
        req.user!.id,
        `Credited ${amount} to ${result.creditedCount} wallets: ${reason}`,
        req.ip
      );

      res.status(200).json({
        status: 'success',
        message: `${result.creditedCount} of ${result.requested} wallets credited.`,
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  static async credit(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { amount, reason, bucket, pending } = req.body;
      const result = await PatientWalletAdminService.creditByAdmin({
        adminId: req.user!.id,
        userId: req.params.userId,
        amount,
        reason,
        bucket: bucket as PatientWalletBucket | undefined,
        pending,
      });

      logAudit(
        'WALLET_ADMIN_CREDIT',
        req.user!.id,
        `Credited ${amount} to user ${req.params.userId}: ${reason}`,
        req.ip
      );

      res.status(200).json({
        status: 'success',
        message: 'Wallet credited.',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  static async debit(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { amount, reason } = req.body;
      const result = await PatientWalletAdminService.debitByAdmin({
        adminId: req.user!.id,
        userId: req.params.userId,
        amount,
        reason,
      });

      logAudit(
        'WALLET_ADMIN_DEBIT',
        req.user!.id,
        `Deducted ${amount} from user ${req.params.userId}: ${reason}`,
        req.ip
      );

      res.status(200).json({
        status: 'success',
        message: 'Wallet debited.',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  static async settleWithdrawal(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { approve, note } = req.body;
      const result = await PatientWalletAdminService.settleWithdrawal({
        adminId: req.user!.id,
        transactionId: req.params.id,
        approve,
        note,
      });

      logAudit(
        'WALLET_ADMIN_SETTLE',
        req.user!.id,
        `${approve ? 'Approved' : 'Rejected'} withdrawal ${req.params.id}`,
        req.ip
      );

      res.status(200).json({
        status: 'success',
        message: approve ? 'Withdrawal approved.' : 'Withdrawal rejected and returned.',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  static async reverse(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await PatientWalletAdminService.reverseTransaction({
        adminId: req.user!.id,
        transactionId: req.params.id,
        reason: req.body?.reason,
      });

      logAudit(
        'WALLET_ADMIN_REVERSE',
        req.user!.id,
        `Reversed wallet transaction ${req.params.id}`,
        req.ip
      );

      res.status(200).json({ status: 'success', message: 'Transaction reversed.', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async approvePending(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await PatientWalletAdminService.approvePending({
        adminId: req.user!.id,
        transactionId: req.params.id,
      });

      logAudit(
        'WALLET_ADMIN_APPROVE_PENDING',
        req.user!.id,
        `Approved pending reward ${req.params.id}`,
        req.ip
      );

      res.status(200).json({ status: 'success', message: 'Reward approved.', data: result });
    } catch (error) {
      next(error);
    }
  }
}
