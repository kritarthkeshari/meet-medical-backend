import { UsersService } from '../../../../src/modules/users/users.service';
import prisma from '../../../../src/utils/prisma';
import { VerificationStatus } from '@prisma/client';

// Mock dependencies before importing
jest.mock('../../../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn() },
    patientProfile: { findUnique: jest.fn(), update: jest.fn() },
    staffProfile: { findUnique: jest.fn(), update: jest.fn() },
  },
}));

describe('UsersService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('getProfile', () => {
    it('should throw NotFoundError if user does not exist', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
      await expect(UsersService.getProfile('1')).rejects.toThrow('User not found.');
    });

    it('should return user profile details', async () => {
      const mockUser = { id: '1', name: 'John Doe', email: 'john@test.com' };
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(mockUser);
      
      const result = await UsersService.getProfile('1');
      expect(result).toEqual(mockUser);
    });
  });

  describe('updatePatientProfile', () => {
    it('should throw NotFoundError if patient profile does not exist', async () => {
      (prisma.patientProfile.findUnique as jest.Mock).mockResolvedValue(null);
      await expect(UsersService.updatePatientProfile('1', {})).rejects.toThrow('Patient profile not found.');
    });

    it('should update patient profile successfully', async () => {
      (prisma.patientProfile.findUnique as jest.Mock).mockResolvedValue({ userId: '1' });
      (prisma.patientProfile.update as jest.Mock).mockResolvedValue({ userId: '1', bloodGroup: 'O+' });
      
      const result = await UsersService.updatePatientProfile('1', { bloodGroup: 'O+' });
      expect(result.bloodGroup).toBe('O+');
    });
  });

  describe('updateStaffProfile', () => {
    it('should throw NotFoundError if staff profile does not exist', async () => {
      (prisma.staffProfile.findUnique as jest.Mock).mockResolvedValue(null);
      await expect(UsersService.updateStaffProfile('1', {})).rejects.toThrow('Staff profile not found.');
    });

    it('should update staff profile successfully', async () => {
      (prisma.staffProfile.findUnique as jest.Mock).mockResolvedValue({ userId: '1' });
      (prisma.staffProfile.update as jest.Mock).mockResolvedValue({ userId: '1', specialization: 'Cardiology' });
      
      const result = await UsersService.updateStaffProfile('1', { specialization: 'Cardiology' });
      expect(result.specialization).toBe('Cardiology');
    });
  });

  describe('updateLocation', () => {
    it('should throw BadRequestError if staff profile does not exist', async () => {
      (prisma.staffProfile.findUnique as jest.Mock).mockResolvedValue(null);
      await expect(UsersService.updateLocation('1', 10, 20)).rejects.toThrow('Only staff accounts can update GPS coordinates.');
    });

    it('should update staff location successfully', async () => {
      (prisma.staffProfile.findUnique as jest.Mock).mockResolvedValue({ userId: '1' });
      (prisma.staffProfile.update as jest.Mock).mockResolvedValue({ id: 'staff-1', latitude: 10, longitude: 20, isOnline: true });
      
      const result = await UsersService.updateLocation('1', 10, 20);
      expect(result.latitude).toBe(10);
      expect(result.longitude).toBe(20);
    });
  });

  describe('verifyStaff', () => {
    it('should throw NotFoundError if staff profile does not exist', async () => {
      (prisma.staffProfile.findUnique as jest.Mock).mockResolvedValue(null);
      await expect(UsersService.verifyStaff('staff-1', VerificationStatus.APPROVED)).rejects.toThrow('Staff profile not found.');
    });

    it('should update staff verification status successfully', async () => {
      (prisma.staffProfile.findUnique as jest.Mock).mockResolvedValue({ id: 'staff-1', user: { name: 'Dr. John' } });
      (prisma.staffProfile.update as jest.Mock).mockResolvedValue({ id: 'staff-1', verificationStatus: VerificationStatus.APPROVED });
      
      const result = await UsersService.verifyStaff('staff-1', VerificationStatus.APPROVED);
      expect(result.verificationStatus).toBe(VerificationStatus.APPROVED);
    });
  });
});
