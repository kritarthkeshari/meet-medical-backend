jest.mock('../../src/utils/prisma', () => {
  const user = { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() };
  const referralCode = { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), updateMany: jest.fn() };
  const referralReward = { create: jest.fn() };
  const client = { user, referralCode, referralReward };
  return { __esModule: true, default: { ...client, $transaction: jest.fn(async (fn) => fn(client)) } };
});
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../../src/modules/patientWallet/patient-wallet.service', () => ({
  PatientWalletService: { credit: jest.fn().mockResolvedValue({}), getBalance: jest.fn() },
}));
jest.mock('../../src/modules/referrals/referrals.admin.service', () => ({
  ReferralsAdminService: { getSettings: jest.fn() },
}));

import prisma from '../../src/utils/prisma';
import { PatientWalletService } from '../../src/modules/patientWallet/patient-wallet.service';
import { ReferralsAdminService } from '../../src/modules/referrals/referrals.admin.service';
import { ReferralsService, normaliseReferralCode } from '../../src/modules/referrals/referrals.service';

const db = prisma as any;
const credit = PatientWalletService.credit as jest.Mock;
const settings = { enabled: true, referrerAmount: 100, refereeAmount: 50, referrerPoints: 100, refereePoints: 50, maxUsages: 50 };
const code = { id: 'code-1', code: 'DOC-ABC123', userId: 'referrer', usageCount: 0, maxUsages: 50, isActive: true };

beforeEach(() => {
  jest.clearAllMocks();
  (ReferralsAdminService.getSettings as jest.Mock).mockResolvedValue(settings);
  db.referralCode.findUnique.mockResolvedValue(code);
  db.user.findUnique.mockResolvedValue({ id: 'friend', referredBy: null });
  db.user.updateMany.mockResolvedValue({ count: 1 });
  db.referralCode.updateMany.mockResolvedValue({ count: 1 });
  db.user.update.mockResolvedValue({});
  db.referralReward.create.mockResolvedValue({});
  db.$transaction.mockImplementation(async (fn: any) => fn(db));
});

test('normalises typed codes', () => {
  expect(normaliseReferralCode('  doc-abc123 ')).toBe('DOC-ABC123');
});

test('a lower-case code is matched and both sides are paid the admin amounts', async () => {
  const result = await ReferralsService.applyReferralCode('friend', ' doc-abc123');
  expect(db.referralCode.findUnique).toHaveBeenCalledWith({ where: { code: 'DOC-ABC123' } });
  expect(credit).toHaveBeenCalledTimes(2);
  expect(credit).toHaveBeenCalledWith(expect.objectContaining({ userId: 'friend', amount: 50, reference: 'PWREF-REFEREE-code-1-friend' }), db);
  expect(credit).toHaveBeenCalledWith(expect.objectContaining({ userId: 'referrer', amount: 100, reference: 'PWREF-REFERRER-code-1-friend' }), db);
  expect(db.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'friend', referredBy: null } }));
  expect(result).toMatchObject({ pointsEarned: 50, walletCredited: 50 });
});

test('own code is refused', async () => {
  await expect(ReferralsService.applyReferralCode('referrer', 'DOC-ABC123')).rejects.toMatchObject({ statusCode: 400 });
  expect(credit).not.toHaveBeenCalled();
});

test('a second code is refused once the user has been referred', async () => {
  db.user.findUnique.mockResolvedValue({ id: 'friend', referredBy: 'DOC-OTHER1' });
  await expect(ReferralsService.applyReferralCode('friend', 'DOC-ABC123')).rejects.toMatchObject({ statusCode: 409 });
  expect(credit).not.toHaveBeenCalled();
});

test('a racing second apply loses inside the transaction and pays nothing', async () => {
  // Both requests read referredBy = null; only one conditional write matches.
  db.user.updateMany.mockResolvedValue({ count: 0 });
  await expect(ReferralsService.applyReferralCode('friend', 'DOC-ABC123')).rejects.toMatchObject({ statusCode: 409 });
  expect(credit).not.toHaveBeenCalled();
  expect(db.referralReward.create).not.toHaveBeenCalled();
});

test('the last use of a code cannot be taken twice', async () => {
  db.referralCode.updateMany.mockResolvedValue({ count: 0 });
  await expect(ReferralsService.applyReferralCode('friend', 'DOC-ABC123')).rejects.toMatchObject({ statusCode: 400 });
  expect(credit).not.toHaveBeenCalled();
});

test('used-up, inactive, unknown codes and a paused programme are refused', async () => {
  db.referralCode.findUnique.mockResolvedValueOnce({ ...code, usageCount: 50 });
  await expect(ReferralsService.applyReferralCode('friend', 'DOC-ABC123')).rejects.toMatchObject({ statusCode: 400 });
  db.referralCode.findUnique.mockResolvedValueOnce({ ...code, isActive: false });
  await expect(ReferralsService.applyReferralCode('friend', 'DOC-ABC123')).rejects.toMatchObject({ statusCode: 400 });
  db.referralCode.findUnique.mockResolvedValueOnce(null);
  await expect(ReferralsService.applyReferralCode('friend', 'DOC-NOPE00')).rejects.toMatchObject({ statusCode: 404 });
  (ReferralsAdminService.getSettings as jest.Mock).mockResolvedValueOnce({ ...settings, enabled: false });
  await expect(ReferralsService.applyReferralCode('friend', 'DOC-ABC123')).rejects.toMatchObject({ statusCode: 400 });
  expect(credit).not.toHaveBeenCalled();
});

test('a zero rupee setting pays points only instead of failing the referral', async () => {
  (ReferralsAdminService.getSettings as jest.Mock).mockResolvedValue({ ...settings, refereeAmount: 0, referrerAmount: 0 });
  await expect(ReferralsService.applyReferralCode('friend', 'DOC-ABC123')).resolves.toMatchObject({ walletCredited: 0 });
  expect(credit).not.toHaveBeenCalled();
  expect(db.referralReward.create).toHaveBeenCalledTimes(2);
});

test('code creation retries on a collision and returns a code made meanwhile', async () => {
  db.referralCode.findFirst
    .mockResolvedValueOnce(null) // nothing yet
    .mockResolvedValueOnce({ id: 'code-2', code: 'DOC-FFFFFF', userId: 'u' }); // a parallel request won
  db.referralCode.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
  await expect(ReferralsService.getOrCreateReferralCode('u')).resolves.toMatchObject({ id: 'code-2' });
});
