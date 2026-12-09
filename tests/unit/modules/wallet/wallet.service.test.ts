import { TransactionType, TransactionStatus } from '@prisma/client';

const mockPrisma = {
  staffProfile: { findUnique: jest.fn(), update: jest.fn() },
  vendorProfile: { findUnique: jest.fn(), update: jest.fn() },
  walletTransaction: {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    count: jest.fn(),
    aggregate: jest.fn(),
  },
  $transaction: jest.fn(),
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

import { WalletService } from '../../../../src/modules/wallet/wallet.service';

/** Neither a staff nor a vendor profile exists for this user. */
function noProfiles() {
  mockPrisma.staffProfile.findUnique.mockResolvedValue(null);
  mockPrisma.vendorProfile.findUnique.mockResolvedValue(null);
}

function asStaff(over: Record<string, unknown> = {}) {
  mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 's1', walletBalance: 1000, ...over });
  mockPrisma.vendorProfile.findUnique.mockResolvedValue(null);
}

function asVendor(over: Record<string, unknown> = {}) {
  mockPrisma.staffProfile.findUnique.mockResolvedValue(null);
  mockPrisma.vendorProfile.findUnique.mockResolvedValue({ id: 'v1', walletBalance: 1000, ...over });
}

describe('WalletService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('resolveWalletOwner', () => {
    it('resolves a staff account', async () => {
      asStaff();
      await expect(WalletService.resolveWalletOwner('user-1')).resolves.toMatchObject({
        type: 'STAFF',
        id: 's1',
      });
    });

    it('resolves a vendor account', async () => {
      asVendor();
      await expect(WalletService.resolveWalletOwner('user-1')).resolves.toMatchObject({
        type: 'VENDOR',
        id: 'v1',
      });
    });

    it('rejects a user who is neither', async () => {
      noProfiles();
      await expect(WalletService.resolveWalletOwner('user-1')).rejects.toThrow(
        /only available to staff and vendor/
      );
    });
  });

  describe('getWalletDetails', () => {
    it('rejects users without a wallet', async () => {
      noProfiles();
      await expect(WalletService.getWalletDetails('user-1')).rejects.toThrow(
        /only available to staff and vendor/
      );
    });

    it('returns balance and transactions for staff', async () => {
      asStaff({ walletBalance: 5000 });
      mockPrisma.walletTransaction.findMany.mockResolvedValue([{ id: 'tx1' }, { id: 'tx2' }]);

      const result = await WalletService.getWalletDetails('user-1');

      expect(result.ownerType).toBe('STAFF');
      expect(result.walletBalance).toBe(5000);
      expect(result.transactions).toHaveLength(2);
      expect(mockPrisma.walletTransaction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { staffProfileId: 's1' } })
      );
    });

    it('scopes the feed to the vendor when the caller is a vendor', async () => {
      asVendor({ walletBalance: 750 });
      mockPrisma.walletTransaction.findMany.mockResolvedValue([]);

      const result = await WalletService.getWalletDetails('user-1');

      expect(result.ownerType).toBe('VENDOR');
      expect(mockPrisma.walletTransaction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { vendorProfileId: 'v1' } })
      );
    });
  });

  describe('creditEarning', () => {
    it('skips a non-positive amount rather than writing a bogus ledger row', async () => {
      const result = await WalletService.creditEarning({
        ownerType: 'STAFF',
        ownerId: 's1',
        amount: 0,
        domain: 'SERVICE_BOOKING',
        refId: 'b1',
      });

      expect(result).toBeNull();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('is idempotent: an already-recorded credit is not paid twice', async () => {
      const existing = { id: 'tx-1', reference: 'TX-EARN-SERVICE_BOOKING-b1' };
      mockPrisma.walletTransaction.findUnique.mockResolvedValue(existing);

      const result = await WalletService.creditEarning({
        ownerType: 'STAFF',
        ownerId: 's1',
        amount: 960,
        domain: 'SERVICE_BOOKING',
        refId: 'b1',
      });

      expect(result).toBe(existing);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('credits a staff wallet and writes the matching ledger row', async () => {
      mockPrisma.walletTransaction.findUnique.mockResolvedValue(null);
      const txMock = {
        walletTransaction: { create: jest.fn().mockResolvedValue({ id: 'tx-1' }) },
        staffProfile: { update: jest.fn() },
        vendorProfile: { update: jest.fn() },
      };
      mockPrisma.$transaction.mockImplementation((fn: any) => fn(txMock));

      await WalletService.creditEarning({
        ownerType: 'STAFF',
        ownerId: 's1',
        amount: 960,
        domain: 'SERVICE_BOOKING',
        refId: 'b1',
      });

      expect(txMock.walletTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          staffProfileId: 's1',
          vendorProfileId: null,
          bookingId: 'b1',
          amount: 960,
          type: TransactionType.EARNING,
          status: TransactionStatus.COMPLETED,
          reference: 'TX-EARN-SERVICE_BOOKING-b1',
        }),
      });
      expect(txMock.staffProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { walletBalance: { increment: 960 } } })
      );
      expect(txMock.vendorProfile.update).not.toHaveBeenCalled();
    });

    it('credits a vendor wallet and uses the domain-specific booking FK', async () => {
      mockPrisma.walletTransaction.findUnique.mockResolvedValue(null);
      const txMock = {
        walletTransaction: { create: jest.fn().mockResolvedValue({ id: 'tx-2' }) },
        staffProfile: { update: jest.fn() },
        vendorProfile: { update: jest.fn() },
      };
      mockPrisma.$transaction.mockImplementation((fn: any) => fn(txMock));

      await WalletService.creditEarning({
        ownerType: 'VENDOR',
        ownerId: 'v1',
        amount: 400,
        domain: 'LAB_BOOKING',
        refId: 'lab-1',
      });

      expect(txMock.walletTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          staffProfileId: null,
          vendorProfileId: 'v1',
          labBookingId: 'lab-1',
          reference: 'TX-EARN-LAB_BOOKING-lab-1',
        }),
      });
      expect(txMock.vendorProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { walletBalance: { increment: 400 } } })
      );
      expect(txMock.staffProfile.update).not.toHaveBeenCalled();
    });

    it('swallows a unique-reference race as a duplicate, not an error', async () => {
      mockPrisma.walletTransaction.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'tx-winner' });
      mockPrisma.$transaction.mockRejectedValue({ code: 'P2002' });

      const result = await WalletService.creditEarning({
        ownerType: 'STAFF',
        ownerId: 's1',
        amount: 100,
        domain: 'NURSING_REQUEST',
        refId: 'n1',
      });

      expect(result).toEqual({ id: 'tx-winner' });
    });
  });

  describe('requestWithdrawal', () => {
    it('rejects users without a wallet', async () => {
      noProfiles();
      await expect(WalletService.requestWithdrawal('user-1', 500)).rejects.toThrow(
        /only available to staff and vendor/
      );
    });

    it('rejects an amount above the balance', async () => {
      asStaff({ walletBalance: 100 });
      await expect(WalletService.requestWithdrawal('user-1', 500)).rejects.toThrow(/Insufficient/);
    });

    it('holds the funds by debiting the staff balance immediately', async () => {
      asStaff({ walletBalance: 1000 });
      const txMock = {
        staffProfile: { update: jest.fn().mockResolvedValue({ walletBalance: 500 }) },
        vendorProfile: { update: jest.fn() },
        walletTransaction: {
          create: jest.fn().mockResolvedValue({ id: 'tx1', type: TransactionType.WITHDRAWAL }),
        },
      };
      mockPrisma.$transaction.mockImplementation((fn: any) => fn(txMock));

      const result = await WalletService.requestWithdrawal('user-1', 500);

      expect(result.type).toBe(TransactionType.WITHDRAWAL);
      expect(txMock.staffProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { walletBalance: { decrement: 500 } } })
      );
    });

    it('debits the vendor balance for a vendor caller', async () => {
      asVendor({ walletBalance: 1000 });
      const txMock = {
        staffProfile: { update: jest.fn() },
        vendorProfile: { update: jest.fn().mockResolvedValue({ walletBalance: 500 }) },
        walletTransaction: {
          create: jest.fn().mockResolvedValue({ id: 'tx1', type: TransactionType.WITHDRAWAL }),
        },
      };
      mockPrisma.$transaction.mockImplementation((fn: any) => fn(txMock));

      await WalletService.requestWithdrawal('user-1', 500);

      expect(txMock.vendorProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { walletBalance: { decrement: 500 } } })
      );
      expect(txMock.staffProfile.update).not.toHaveBeenCalled();
    });
  });

  describe('settleTransaction', () => {
    it('rejects if the transaction does not exist', async () => {
      mockPrisma.walletTransaction.findUnique.mockResolvedValue(null);
      await expect(
        WalletService.settleTransaction('admin-1', 'tx-1', TransactionStatus.COMPLETED)
      ).rejects.toThrow(/not found/);
    });

    it('rejects anything that is not a pending withdrawal', async () => {
      mockPrisma.walletTransaction.findUnique.mockResolvedValue({
        id: 'tx-1',
        type: TransactionType.EARNING,
        status: TransactionStatus.COMPLETED,
      });
      await expect(
        WalletService.settleTransaction('admin-1', 'tx-1', TransactionStatus.COMPLETED)
      ).rejects.toThrow(/Only pending withdrawal/);
    });

    it('approves a pending withdrawal without touching the balance', async () => {
      mockPrisma.walletTransaction.findUnique.mockResolvedValue({
        id: 'tx-1',
        type: TransactionType.WITHDRAWAL,
        status: TransactionStatus.PENDING,
        staffProfileId: 's1',
        vendorProfileId: null,
        amount: 500,
      });
      const txMock = {
        walletTransaction: {
          update: jest.fn().mockResolvedValue({ id: 'tx-1', status: TransactionStatus.COMPLETED }),
        },
        staffProfile: { update: jest.fn() },
        vendorProfile: { update: jest.fn() },
      };
      mockPrisma.$transaction.mockImplementation((fn: any) => fn(txMock));

      const result = await WalletService.settleTransaction(
        'admin-1',
        'tx-1',
        TransactionStatus.COMPLETED
      );

      expect(result.status).toBe(TransactionStatus.COMPLETED);
      // The funds were already held at request time.
      expect(txMock.staffProfile.update).not.toHaveBeenCalled();
    });

    it('refunds a staff balance when the withdrawal is rejected', async () => {
      mockPrisma.walletTransaction.findUnique.mockResolvedValue({
        id: 'tx-1',
        type: TransactionType.WITHDRAWAL,
        status: TransactionStatus.PENDING,
        staffProfileId: 's1',
        vendorProfileId: null,
        amount: 500,
      });
      const txMock = {
        walletTransaction: {
          update: jest.fn().mockResolvedValue({ id: 'tx-1', status: TransactionStatus.FAILED }),
        },
        staffProfile: { update: jest.fn() },
        vendorProfile: { update: jest.fn() },
      };
      mockPrisma.$transaction.mockImplementation((fn: any) => fn(txMock));

      await WalletService.settleTransaction('admin-1', 'tx-1', TransactionStatus.FAILED);

      expect(txMock.staffProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { walletBalance: { increment: 500 } } })
      );
    });

    it('refunds a vendor balance when the withdrawal is rejected', async () => {
      mockPrisma.walletTransaction.findUnique.mockResolvedValue({
        id: 'tx-1',
        type: TransactionType.WITHDRAWAL,
        status: TransactionStatus.PENDING,
        staffProfileId: null,
        vendorProfileId: 'v1',
        amount: 500,
      });
      const txMock = {
        walletTransaction: {
          update: jest.fn().mockResolvedValue({ id: 'tx-1', status: TransactionStatus.FAILED }),
        },
        staffProfile: { update: jest.fn() },
        vendorProfile: { update: jest.fn() },
      };
      mockPrisma.$transaction.mockImplementation((fn: any) => fn(txMock));

      await WalletService.settleTransaction('admin-1', 'tx-1', TransactionStatus.FAILED);

      expect(txMock.vendorProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { walletBalance: { increment: 500 } } })
      );
      expect(txMock.staffProfile.update).not.toHaveBeenCalled();
    });
  });
});
