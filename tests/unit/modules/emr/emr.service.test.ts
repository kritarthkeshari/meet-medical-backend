import { Role, StaffType } from '@prisma/client';

const mockPrisma = {
  staffProfile: { findUnique: jest.fn() },
  patientProfile: { findUnique: jest.fn() },
  eMRRecord: { create: jest.fn(), findMany: jest.fn() },
  auditLog: { create: jest.fn() },
  $transaction: jest.fn(),
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
jest.mock('../../../../src/utils/crypto', () => ({
  encrypt: jest.fn((text: string) => `encrypted_${text}`),
  decrypt: jest.fn((text: string) => text.replace('encrypted_', '')),
  encryptJSON: jest.fn((obj: any) => `encrypted_json_${JSON.stringify(obj)}`),
  decryptJSON: jest.fn((text: string) => JSON.parse(text.replace('encrypted_json_', ''))),
}));

import { EMRService } from '../../../../src/modules/emr/emr.service';
import { encrypt, encryptJSON } from '../../../../src/utils/crypto';

describe('EMRService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('createRecord', () => {
    it('should reject non-staff users', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue(null);
      await expect(EMRService.createRecord('user-1', { notes: 'test' })).rejects.toThrow(/Only registered staff/);
    });

    it('should reject non-Doctor/Nurse staff types', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 's1', staffType: StaffType.CARETAKER });
      await expect(EMRService.createRecord('user-1', { notes: 'test' })).rejects.toThrow(/Only Doctors and Nurses/);
    });

    it('should encrypt notes and create EMR record', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue({ id: 's1', staffType: StaffType.DOCTOR, userId: 'user-1' });
      const txMock = {
        eMRRecord: { create: jest.fn().mockResolvedValue({ id: 'emr-1', patientId: 'p1', staffId: 's1', createdAt: new Date() }) },
        auditLog: { create: jest.fn() },
      };
      mockPrisma.$transaction.mockImplementation((fn: any) => fn(txMock));

      const result = await EMRService.createRecord('user-1', {
        patientId: 'p1', notes: 'Patient stable', vitals: { bp: '120/80' },
      });

      expect(encrypt).toHaveBeenCalledWith('Patient stable');
      expect(encryptJSON).toHaveBeenCalledWith({ bp: '120/80' });
      expect(txMock.auditLog.create).toHaveBeenCalled(); // Compliance audit log
      expect(result.notes).toBe('Patient stable');
    });
  });

  describe('getPatientRecords', () => {
    it('should reject patient viewing other patients records', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'p1' });
      await expect(EMRService.getPatientRecords('user-1', Role.PATIENT, 'p2'))
        .rejects.toThrow(/only view your own/);
    });

    it('should reject staff with no profile', async () => {
      mockPrisma.staffProfile.findUnique.mockResolvedValue(null);
      await expect(EMRService.getPatientRecords('user-1', Role.STAFF, 'p1'))
        .rejects.toThrow(/Staff account not active/);
    });

    it('should fetch and decrypt records for authorized access', async () => {
      mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'p1' });
      mockPrisma.eMRRecord.findMany.mockResolvedValue([{
        id: 'emr-1',
        patientId: 'p1',
        createdAt: new Date(),
        notesEncrypted: 'encrypted_Patient stable',
        vitalsEncrypted: 'encrypted_json_{"bp":"120/80"}',
        prescEncrypted: null,
        planEncrypted: null,
        staff: { id: 's1', staffType: 'DOCTOR', user: { name: 'Dr. Test', phone: '+1234' } },
      }]);
      mockPrisma.auditLog.create.mockResolvedValue({});

      const result = await EMRService.getPatientRecords('user-1', Role.PATIENT, 'p1');
      expect(result).toHaveLength(1);
      expect(result[0].notes).toBe('Patient stable');
      expect(result[0].vitals).toEqual({ bp: '120/80' });
      expect(mockPrisma.auditLog.create).toHaveBeenCalled(); // READ audit
    });
  });
});
