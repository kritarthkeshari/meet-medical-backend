const mockPrisma: any = { $queryRaw: jest.fn(), user: { findUnique: jest.fn(), update: jest.fn() }, vendorProfile: { findUnique: jest.fn(), update: jest.fn() }, providerRegistrationDraft: { findUnique: jest.fn() } };
mockPrisma.$transaction = (callback: any) => callback(mockPrisma);
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
import { VendorsService } from '../../../src/modules/vendors/vendors.service';
it('completes a registration-created vendor without making another account or bypassing review', async () => {
  mockPrisma.user.findUnique.mockResolvedValue({role:'VENDOR'});
  mockPrisma.vendorProfile.findUnique.mockResolvedValue({businessType:'LAB'});
  await VendorsService.onboardVendor('vendor-1', {companyName:'Care Lab',businessType:'LAB',address:'Care Road',taxId:'GST123'});
  expect(mockPrisma.vendorProfile.update).toHaveBeenCalledWith(expect.objectContaining({where:{userId:'vendor-1'},data:expect.objectContaining({taxId:'GST123',approvalStatus:'PENDING'})}));
});
