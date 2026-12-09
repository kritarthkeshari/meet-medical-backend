import prisma from '../../utils/prisma';
import { encrypt, decrypt, encryptJSON, decryptJSON } from '../../utils/crypto';
import { NotFoundError, ForbiddenError, BadRequestError } from '../../utils/errors';
import { Role, StaffType } from '@prisma/client';
import logger from '../../utils/logger';

export class EMRService {
  /**
   * Encrypts and saves an EMR record. Only Doctor/Nurse staff can create.
   */
  static async createRecord(staffUserId: string, data: any) {
    const staff = await prisma.staffProfile.findUnique({
      where: { userId: staffUserId },
    });

    if (!staff) {
      throw new BadRequestError('Only registered staff profiles can write EMR records.');
    }

    if (staff.staffType !== StaffType.DOCTOR && staff.staffType !== StaffType.NURSE) {
      throw new ForbiddenError('Only Doctors and Nurses can write EMR entries.');
    }

    // Encrypt fields at application level
    const notesEncrypted = encrypt(data.notes);
    const vitalsEncrypted = data.vitals ? encryptJSON(data.vitals) : null;
    const prescEncrypted = data.prescriptions ? encryptJSON(data.prescriptions) : null;
    const planEncrypted = data.carePlan ? encrypt(data.carePlan) : null;

    const record = await prisma.$transaction(async (tx) => {
      const emr = await tx.eMRRecord.create({
        data: {
          patientId: data.patientId,
          staffId: staff.id,
          notesEncrypted,
          vitalsEncrypted,
          prescEncrypted,
          planEncrypted,
        },
      });

      // Write compliance AuditLog
      await tx.auditLog.create({
        data: {
          userId: staff.userId,
          action: 'WRITE_EMR',
          details: `Doctor/Nurse created EMR record: ${emr.id} for patient profile: ${data.patientId}`,
        },
      });

      return emr;
    });

    logger.info(`EMR Record ${record.id} written for patient ${data.patientId} by staff ${staff.id}`);
    
    // Return record with raw fields decrypted for the creator's confirmation
    return {
      id: record.id,
      patientId: record.patientId,
      staffId: record.staffId,
      vitals: data.vitals || null,
      prescriptions: data.prescriptions || null,
      notes: data.notes,
      carePlan: data.carePlan || null,
      createdAt: record.createdAt,
    };
  }

  /**
   * Fetches EMR history for a patient. Checks access permissions and writes AuditLog.
   */
  static async getPatientRecords(requestingUserId: string, requestingRole: Role, patientId: string) {
    // 1. Authorization check
    if (requestingRole === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({
        where: { userId: requestingUserId },
      });
      if (!patient || patient.id !== patientId) {
        throw new ForbiddenError('You can only view your own medical records.');
      }
    } else if (requestingRole === Role.STAFF) {
      const staff = await prisma.staffProfile.findUnique({
        where: { userId: requestingUserId },
      });
      if (!staff) {
        throw new ForbiddenError('Staff account not active.');
      }
    }

    // 2. Fetch records
    const records = await prisma.eMRRecord.findMany({
      where: { patientId },
      include: {
        staff: {
          include: {
            user: { select: { name: true, phone: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // 3. Write compliance AuditLog entry in database
    await prisma.auditLog.create({
      data: {
        userId: requestingUserId,
        action: 'READ_EMR',
        details: `Requested EMR records feed for patient profile: ${patientId}. Records read count: ${records.length}`,
      },
    });

    // 4. Decrypt records dynamically for delivery
    return records.map((record: any) => {
      try {
        return {
          id: record.id,
          patientId: record.patientId,
          createdAt: record.createdAt,
          staff: {
            id: record.staff.id,
            name: record.staff.user.name,
            phone: record.staff.user.phone,
            staffType: record.staff.staffType,
          },
          notes: decrypt(record.notesEncrypted),
          vitals: record.vitalsEncrypted ? decryptJSON(record.vitalsEncrypted) : null,
          prescriptions: record.prescEncrypted ? decryptJSON(record.prescEncrypted) : null,
          carePlan: record.planEncrypted ? decrypt(record.planEncrypted) : null,
        };
      } catch (err) {
        logger.error(`EMR Decryption failed for record ID: ${record.id} - Error: ${(err as Error).message}`);
        return {
          id: record.id,
          patientId: record.patientId,
          createdAt: record.createdAt,
          error: 'Decryption failed. Integrity check compromised or key changed.',
        };
      }
    });
  }
}
