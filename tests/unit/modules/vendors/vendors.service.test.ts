const mockPrisma: any = {
  $queryRaw: jest.fn(), providerRegistrationDraft: { findUnique: jest.fn() },
  user: { update: jest.fn(), findUnique: jest.fn() },
  vendorProfile: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn(), findMany: jest.fn() },
};

mockPrisma.$transaction = (callback: any) => callback(mockPrisma);

jest.mock('../../../../src/utils/prisma', () => {
  const { PrismaClient } = jest.requireActual('@prisma/client');
  return {
    __esModule: true,
    default: mockPrisma,
    PrismaClient: jest.fn(() => mockPrisma),
  };
});

import { VendorsService } from '../../../../src/modules/vendors/vendors.service';

describe('VendorsService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('onboardVendor', () => {
    it('completes the authenticated vendor profile and keeps it pending review', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({role:'VENDOR'});
      mockPrisma.vendorProfile.findUnique.mockResolvedValue({businessType:'PHARMACY'});
      mockPrisma.vendorProfile.update.mockResolvedValue({id:'v1',companyName:'Test Pharma'});
      const result = await VendorsService.onboardVendor('user-1', {companyName:'Test Pharma',businessType:'PHARMACY',address:'Main Road',taxId:'GST123'});
      expect(result.companyName).toBe('Test Pharma');
      expect(mockPrisma.vendorProfile.update).toHaveBeenCalledWith(expect.objectContaining({where:{userId:'user-1'},data:expect.objectContaining({approvalStatus:'PENDING'})}));
      expect(mockPrisma.vendorProfile.create).not.toHaveBeenCalled();
    });
    it('rejects incomplete business details', async () => {
      await expect(VendorsService.onboardVendor('user-1',{companyName:'Test'})).rejects.toThrow(/Complete your business/);
    });
    it('cannot convert another user role into a vendor', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({role:'PATIENT'});
      await expect(VendorsService.onboardVendor('user-1',{companyName:'Test',address:'Road',taxId:'GST'})).rejects.toThrow(/registered vendor account/);
    });
  });

  describe('getVendorProfile', () => {
    it('should throw if vendor not found', async () => {
      mockPrisma.vendorProfile.findUnique.mockResolvedValue(null);
      await expect(VendorsService.getVendorProfile('user-1')).rejects.toThrow(/Vendor profile not found/);
    });

    it('should return vendor with user details', async () => {
      mockPrisma.vendorProfile.findUnique.mockResolvedValue({
        id: 'v1', companyName: 'Pharma', user: { name: 'Vendor', email: 'v@test.com', phone: '+1234' },
      });
      const result = await VendorsService.getVendorProfile('user-1');
      expect(result.user.name).toBe('Vendor');
    });
  });

  describe('getAllVendors', () => {
    it('should return all vendors', async () => {
      mockPrisma.vendorProfile.findMany.mockResolvedValue([{ id: 'v1' }, { id: 'v2' }]);
      const result = await VendorsService.getAllVendors();
      expect(result).toHaveLength(2);
    });
  });
});
