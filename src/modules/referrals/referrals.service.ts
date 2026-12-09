import crypto from 'crypto';
import prisma from '../../utils/prisma';
import { NotFoundError, BadRequestError, ConflictError } from '../../utils/errors';
import logger from '../../utils/logger';
import { PatientWalletService } from '../patientWallet/patient-wallet.service';
import { PatientWalletTxnType } from '@prisma/client';

import { ReferralsAdminService } from './referrals.admin.service';

// What a referral pays is an admin setting, read per application from
// ReferralsAdminService.getSettings(); the defaults live there.

/** How a typed code is matched against the issued ones. */
export const normaliseReferralCode = (code: string): string => code.trim().toUpperCase();

const isUniqueViolation = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === 'P2002';

export class ReferralsService {
  /**
   * Generate a unique referral code for the current user.
   * If the user already has one, return it.
   */
  static async getOrCreateReferralCode(userId: string) {
    const existingCode = await prisma.referralCode.findFirst({
      where: { userId },
    });

    if (existingCode) return existingCode;

    const { maxUsages } = await ReferralsAdminService.getSettings();

    // Two quick opens of the screen can both get here, and a random code can
    // (rarely) collide with someone else's. Either way the unique index
    // rejects the write: re-read for a code made meanwhile, else roll a new one.
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = `DOC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      try {
        const referralCode = await prisma.$transaction(async (tx) => {
          const created = await tx.referralCode.create({
            data: { code, userId, maxUsages },
          });
          await tx.user.update({
            where: { id: userId },
            data: { referralCode: code },
          });
          return created;
        });
        logger.info(`Referral code ${code} generated for user ${userId}`);
        return referralCode;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const madeMeanwhile = await prisma.referralCode.findFirst({ where: { userId } });
        if (madeMeanwhile) return madeMeanwhile;
      }
    }
    throw new ConflictError('Could not create a referral code. Please try again.');
  }

  /**
   * Apply a referral code. Gives points to both referrer and referee.
   * Rules:
   * - Cannot use your own code
   * - Cannot use a code if you've already used one
   * - Code must be active and under max usage limit
   */
  static async applyReferralCode(userId: string, code: string) {
    // Read once, here: what a referral pays is an admin setting, and a change
    // made in the desk has to apply to the next signup, not the next deploy.
    const settings = await ReferralsAdminService.getSettings();
    if (!settings.enabled) {
      throw new BadRequestError('The referral programme is not running at the moment.');
    }

    // Codes are issued upper-case (DOC-AB12CD); people type them however.
    code = normaliseReferralCode(code);

    const referralCode = await prisma.referralCode.findUnique({
      where: { code },
    });

    if (!referralCode) throw new NotFoundError('Invalid referral code.');

    if (!referralCode.isActive) {
      throw new BadRequestError('This referral code is no longer active.');
    }

    if (referralCode.usageCount >= referralCode.maxUsages) {
      throw new BadRequestError('This referral code has reached its maximum usage limit.');
    }

    if (referralCode.userId === userId) {
      throw new BadRequestError('You cannot use your own referral code.');
    }
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) throw new NotFoundError('User not found.');

    if (user.referredBy) {
      throw new ConflictError('You have already used a referral code.');
    }

    const result = await prisma.$transaction(async (tx) => {
      // Mark user as referred. Conditional, so two applies racing each other
      // (a double tap, or two different codes at once) cannot both pass the
      // `referredBy` check above and pay out twice: only one write matches.
      const claimed = await tx.user.updateMany({
        where: { id: userId, referredBy: null },
        data: {
          referredBy: code,
          referralPoints: { increment: settings.refereePoints },
        },
      });
      if (claimed.count !== 1) {
        throw new ConflictError('You have already used a referral code.');
      }

      // Take one use of the code, again conditionally, so the last free use
      // cannot be taken by two signups at once.
      const used = await tx.referralCode.updateMany({
        where: { id: referralCode.id, isActive: true, usageCount: { lt: referralCode.maxUsages } },
        data: { usageCount: { increment: 1 } },
      });
      if (used.count !== 1) {
        throw new BadRequestError('This referral code has reached its maximum usage limit.');
      }

      // Credit referrer
      await tx.user.update({
        where: { id: referralCode.userId },
        data: {
          referralPoints: { increment: settings.referrerPoints },
        },
      });

      // Create reward records for audit trail
      const referrerReward = await tx.referralReward.create({
        data: {
          userId: referralCode.userId,
          points: settings.referrerPoints,
          reason: 'REFERRER_BONUS',
          referralCodeId: referralCode.id,
        },
      });

      const refereeReward = await tx.referralReward.create({
        data: {
          userId,
          points: settings.refereePoints,
          reason: 'REFEREE_BONUS',
          referralCodeId: referralCode.id,
        },
      });

      // The rupee side of the same reward. Inside the transaction so points
      // and wallet money either both land or neither does — a user who sees
      // the points but not the money would be a support ticket every time.
      // A zero amount is a valid admin setting (points only); the wallet
      // refuses zero credits, so skip rather than fail the whole referral.
      if (settings.refereeAmount > 0) await PatientWalletService.credit(
        {
          userId,
          amount: settings.refereeAmount,
          type: PatientWalletTxnType.REFERRAL_REWARD,
          title: 'Welcome reward',
          description: `Applied referral code ${code}`,
          reference: `PWREF-REFEREE-${referralCode.id}-${userId}`,
        },
        tx
      );

      if (settings.referrerAmount > 0) await PatientWalletService.credit(
        {
          userId: referralCode.userId,
          amount: settings.referrerAmount,
          type: PatientWalletTxnType.REFERRAL_REWARD,
          title: 'Referral reward',
          description: 'A friend joined with your code',
          reference: `PWREF-REFERRER-${referralCode.id}-${userId}`,
        },
        tx
      );

      return { referrerReward, refereeReward };
    });

    logger.info(`Referral code ${code} applied by user ${userId}. Referrer: ${referralCode.userId} +${settings.referrerPoints}pts, Referee: ${userId} +${settings.refereePoints}pts`);

    return {
      message:
        `Referral code applied! You earned ${settings.refereePoints} points ` +
        `and ₹${settings.refereeAmount} in your wallet.`,
      pointsEarned: settings.refereePoints,
      walletCredited: settings.refereeAmount,
    };
  }

  /**
   * Get the current user's reward history and total points.
   */
  static async getMyRewards(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { referralPoints: true, referralCode: true, referredBy: true },
    });

    if (!user) throw new NotFoundError('User not found.');

    const rewards = await prisma.referralReward.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });

    // Get the user's referral code usage stats
    const referralCode = await prisma.referralCode.findFirst({
      where: { userId },
    });

    const [wallet, settings] = await Promise.all([
      PatientWalletService.getBalance(userId),
      ReferralsAdminService.getSettings(),
    ]);

    return {
      // False while an admin has paused the programme system-wide: the app
      // says so up front instead of letting a code be shared or typed in vain.
      programmeActive: settings.enabled,
      totalPoints: user.referralPoints,
      rewardsEarned: wallet.lifetimeEarned,
      availableRewards: wallet.availableBalance,
      myReferralCode: user.referralCode,
      referredBy: user.referredBy,
      totalReferrals: referralCode?.usageCount || 0,
      rewardHistory: rewards,
    };
  }

  /**
   * Get referral leaderboard (top referrers by points).
   */
  static async getLeaderboard(limit: number = 20) {
    const topReferrers = await prisma.user.findMany({
      where: {
        referralPoints: { gt: 0 },
      },
      select: {
        id: true,
        name: true,
        referralPoints: true,
        referralCode: true,
      },
      orderBy: { referralPoints: 'desc' },
      take: limit,
    });

    return topReferrers.map((user, index) => ({
      rank: index + 1,
      name: user.name,
      points: user.referralPoints,
      referralCode: user.referralCode,
    }));
  }
}
