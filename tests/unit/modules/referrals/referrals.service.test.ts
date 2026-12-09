const mockPrisma: any = {
  referralCode: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  user: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  referralReward: { findMany: jest.fn(), create: jest.fn() },
  $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
jest.mock('../../../../src/modules/referrals/referrals.admin.service', () => ({
  ReferralsAdminService: {
    getSettings: jest.fn().mockResolvedValue({
      enabled: true, referrerAmount: 100, refereeAmount: 50, referrerPoints: 100, refereePoints: 50, maxUsages: 50,
    }),
  },
}));
jest.mock('../../../../src/modules/patientWallet/patient-wallet.service', () => ({
  PatientWalletService: { credit: jest.fn().mockResolvedValue({}), getBalance: jest.fn() },
}));

import { ReferralsService } from '../../../../src/modules/referrals/referrals.service';

describe('ReferralsService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('getOrCreateReferralCode', () => {
    it('should return existing code if user already has one', async () => {
      const existing = { id: 'rc1', code: 'DOC-ABC123', userId: 'user-1' };
      mockPrisma.referralCode.findFirst.mockResolvedValue(existing);
      const result = await ReferralsService.getOrCreateReferralCode('user-1');
      expect(result.code).toBe('DOC-ABC123');
      expect(mockPrisma.referralCode.create).not.toHaveBeenCalled();
    });

    it('should generate a new code if none exists', async () => {
      mockPrisma.referralCode.findFirst.mockResolvedValue(null);
      mockPrisma.referralCode.create.mockImplementation(({ data }: any) => Promise.resolve({ id: 'rc2', ...data }));
      mockPrisma.user.update.mockResolvedValue({});

      const result = await ReferralsService.getOrCreateReferralCode('user-1');
      expect(result.code).toMatch(/^DOC-[A-F0-9]{6}$/);
    });
  });

  describe('applyReferralCode', () => {
    it('should reject invalid code', async () => {
      mockPrisma.referralCode.findUnique.mockResolvedValue(null);
      await expect(ReferralsService.applyReferralCode('user-2', 'INVALID')).rejects.toThrow(/Invalid referral code/);
    });

    it('should reject inactive code', async () => {
      mockPrisma.referralCode.findUnique.mockResolvedValue({ code: 'DOC-123', isActive: false, userId: 'user-1' });
      await expect(ReferralsService.applyReferralCode('user-2', 'DOC-123')).rejects.toThrow(/no longer active/);
    });

    it('should reject code at max usage', async () => {
      mockPrisma.referralCode.findUnique.mockResolvedValue({ code: 'DOC-123', isActive: true, usageCount: 50, maxUsages: 50, userId: 'user-1' });
      await expect(ReferralsService.applyReferralCode('user-2', 'DOC-123')).rejects.toThrow(/maximum usage/);
    });

    it('should reject self-referral', async () => {
      mockPrisma.referralCode.findUnique.mockResolvedValue({ code: 'DOC-123', isActive: true, usageCount: 0, maxUsages: 50, userId: 'user-1' });
      await expect(ReferralsService.applyReferralCode('user-1', 'DOC-123')).rejects.toThrow(/cannot use your own/);
    });

    it('should reject if already referred', async () => {
      mockPrisma.referralCode.findUnique.mockResolvedValue({ code: 'DOC-123', isActive: true, usageCount: 0, maxUsages: 50, userId: 'user-1' });
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-2', referredBy: 'DOC-OLD' });
      await expect(ReferralsService.applyReferralCode('user-2', 'DOC-123')).rejects.toThrow(/already used/);
    });

    it('should apply code and credit points to both users', async () => {
      mockPrisma.referralCode.findUnique.mockResolvedValue({
        id: 'rc1', code: 'DOC-123', isActive: true, usageCount: 0, maxUsages: 50, userId: 'user-1',
      });
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-2', referredBy: null });

      const txMock = {
        user: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        referralCode: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        referralReward: { create: jest.fn().mockResolvedValue({ id: 'rr1' }) },
      };
      mockPrisma.$transaction.mockImplementation((fn: any) => fn(txMock));

      const result = await ReferralsService.applyReferralCode('user-2', 'DOC-123');
      expect(result.pointsEarned).toBe(50);
      expect(txMock.user.updateMany).toHaveBeenCalledTimes(1); // referee, conditionally
      expect(txMock.user.update).toHaveBeenCalledTimes(1); // referrer
    });
  });

  describe('getLeaderboard', () => {
    it('should return users sorted by referral points', async () => {
      mockPrisma.user.findMany.mockResolvedValue([
        { id: 'u1', name: 'Top', referralPoints: 500, referralCode: 'DOC-1' },
        { id: 'u2', name: 'Second', referralPoints: 300, referralCode: 'DOC-2' },
      ]);

      const result = await ReferralsService.getLeaderboard(10);
      expect(result).toHaveLength(2);
      expect(result[0].rank).toBe(1);
      expect(result[0].points).toBe(500);
    });
  });
});
