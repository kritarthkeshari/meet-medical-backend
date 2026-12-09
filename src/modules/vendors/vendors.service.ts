import { assertRegistrationDraftVersion } from '../providers/provider-registration-draft.service';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../utils/errors';

export class VendorsService {
  /**
   * Onboard a new vendor by creating their profile and updating their role
   */
  static async onboardVendor(userId: string, data: { companyName: string; businessType?: string; address?: string; taxId?: string; registrationDraftVersion?: number }) {
    if (![data.companyName, data.address, data.taxId].every(value => typeof value === 'string' && value.trim())) {
      throw new BadRequestError('Complete your business name, address and GST / Tax ID before submitting.');
    }
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user || user.role !== 'VENDOR') throw new ForbiddenError('Use your registered vendor account.');
      const current = await tx.vendorProfile.findUnique({ where: { userId } });
      if (!current) throw new NotFoundError('Vendor profile not found');
      if (data.businessType && current.businessType && current.businessType !== data.businessType) throw new ConflictError('The registered business role cannot be changed.');
      await assertRegistrationDraftVersion(tx, userId, data.registrationDraftVersion);
      const draft = await tx.providerRegistrationDraft.findUnique({ where: { userId } });
      const payload = draft?.payload as any;
      const ownerName = payload?.fields?.ownerName;
      if (typeof ownerName === 'string' && ownerName.trim().length >= 2 && ownerName.trim().length <= 120) {
        await tx.user.update({ where: { id: userId }, data: { name: ownerName.trim() } });
      }
      return tx.vendorProfile.update({ where: { userId }, data: {
        companyName: data.companyName.trim(), businessType: current.businessType ?? data.businessType,
        address: data.address!.trim(), taxId: data.taxId!.trim(), approvalStatus: 'PENDING',
      } });
    });
  }

  /**
   * Get vendor profile for a given user
   */
  static async getVendorProfile(userId: string) {
    const vendor = await prisma.vendorProfile.findUnique({
      where: { userId },
      include: { user: { select: { name: true, email: true, phone: true } } }
    });
    if (!vendor) throw new NotFoundError('Vendor profile not found');
    return vendor;
  }

  /**
   * Update vendor profile
   */
  static async updateVendorProfile(userId: string, data: any) {
    return prisma.vendorProfile.update({
      where: { userId },
      data
    });
  }

  /**
   * Get all vendors (usually for Admin Panel)
   */
  static async getAllVendors() {
    return prisma.vendorProfile.findMany({
      include: { user: { select: { name: true, email: true, phone: true } } },
      orderBy: { createdAt: 'desc' }
    });
  }
}
