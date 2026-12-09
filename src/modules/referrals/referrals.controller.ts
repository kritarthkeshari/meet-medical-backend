import { Request, Response, NextFunction } from 'express';
import { ReferralsService } from './referrals.service';
import { ReferralsAdminService } from './referrals.admin.service';
import { logAudit } from '../../utils/logger';

export class ReferralsController {
  static async getMyReferralCode(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const [referralCode, settings] = await Promise.all([
        ReferralsService.getOrCreateReferralCode(req.user!.id),
        ReferralsAdminService.getSettings(),
      ]);

      res.status(200).json({
        status: 'success',
        // programmeActive: false while an admin has paused referrals.
        data: { referralCode, programmeActive: settings.enabled },
      });
    } catch (error) {
      next(error);
    }
  }

  static async applyReferralCode(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { code } = req.body;
      const result = await ReferralsService.applyReferralCode(req.user!.id, code);

      logAudit('APPLY_REFERRAL_CODE', req.user!.id, `Applied referral code ${code}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: result.message,
        // Both halves of the reward, because the points alone are not what the
        // user was promised — the wallet money is, and the client should not
        // have to parse it back out of the message.
        data: { pointsEarned: result.pointsEarned, walletCredited: result.walletCredited },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getMyRewards(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rewards = await ReferralsService.getMyRewards(req.user!.id);

      res.status(200).json({
        status: 'success',
        data: rewards,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getLeaderboard(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const limit = parseInt(req.query.limit as string) || 20;
      const leaderboard = await ReferralsService.getLeaderboard(limit);

      res.status(200).json({
        status: 'success',
        data: { leaderboard },
      });
    } catch (error) {
      next(error);
    }
  }
}
