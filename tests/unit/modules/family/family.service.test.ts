const mockPrisma = {
  user: { findUnique: jest.fn() },
  familyMember: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));

import { FamilyService } from '../../../../src/modules/family/family.service';

describe('FamilyService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('addMember', () => {
    it('should reject if member phone not registered', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);
      await expect(FamilyService.addMember('user-1', { memberPhone: '+9999', relationship: 'Spouse' }))
        .rejects.toThrow(/must register on DOCNITY first/);
    });

    it('should reject adding yourself', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
      await expect(FamilyService.addMember('user-1', { memberPhone: '+1234', relationship: 'Self' }))
        .rejects.toThrow(/cannot add yourself/);
    });

    it('should reject duplicate links', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-2' });
      mockPrisma.familyMember.findFirst.mockResolvedValue({ id: 'existing' });
      await expect(FamilyService.addMember('user-1', { memberPhone: '+1234', relationship: 'Spouse' }))
        .rejects.toThrow(/already linked/);
    });

    it('should create family member link on success', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-2' });
      mockPrisma.familyMember.findFirst.mockResolvedValue(null);
      mockPrisma.familyMember.create.mockResolvedValue({
        id: 'fm-1', primaryUserId: 'user-1', memberUserId: 'user-2', relationship: 'Spouse', canViewEMR: false,
      });

      const result = await FamilyService.addMember('user-1', { memberPhone: '+1234', relationship: 'Spouse' });
      expect(result.relationship).toBe('Spouse');
    });
  });

  describe('updateMember', () => {
    it('should reject if member not found', async () => {
      mockPrisma.familyMember.findUnique.mockResolvedValue(null);
      await expect(FamilyService.updateMember('user-1', 'fm-1', { relationship: 'Sibling' }))
        .rejects.toThrow(/not found/);
    });

    it('should reject if not the primary user', async () => {
      mockPrisma.familyMember.findUnique.mockResolvedValue({ id: 'fm-1', primaryUserId: 'other-user' });
      await expect(FamilyService.updateMember('user-1', 'fm-1', { relationship: 'Sibling' }))
        .rejects.toThrow(/only update your own/);
    });
  });

  describe('removeMember', () => {
    it('should reject if member not found', async () => {
      mockPrisma.familyMember.findUnique.mockResolvedValue(null);
      await expect(FamilyService.removeMember('user-1', 'fm-1')).rejects.toThrow(/not found/);
    });

    it('should reject if not the primary user', async () => {
      mockPrisma.familyMember.findUnique.mockResolvedValue({ id: 'fm-1', primaryUserId: 'other-user' });
      await expect(FamilyService.removeMember('user-1', 'fm-1')).rejects.toThrow(/only remove your own/);
    });

    it('should delete the family member link on success', async () => {
      mockPrisma.familyMember.findUnique.mockResolvedValue({ id: 'fm-1', primaryUserId: 'user-1' });
      mockPrisma.familyMember.delete.mockResolvedValue({});

      const result = await FamilyService.removeMember('user-1', 'fm-1');
      expect(result.message).toContain('removed successfully');
    });
  });
});
