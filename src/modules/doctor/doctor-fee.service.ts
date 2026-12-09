import { z } from 'zod';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { doctorPricing } from './doctor-pricing';

const fee = z.number().int().min(0).max(1_000_000);
export const doctorFeeRequestSchema = z.object({
  homeConsultationFee: fee,
  videoConsultationFee: fee,
  reason: z.string().trim().max(1000).optional(),
}).strict();
export const doctorAdminPricingSchema = z.object({
  homeConsultationFee: fee.nullable().optional(),
  videoConsultationFee: fee.nullable().optional(),
  homePlatformCommission: fee.nullable().optional(),
  videoPlatformCommission: fee.nullable().optional(),
  consultationFee: fee.nullable().optional(),
  platformCommission: fee.nullable().optional(),
}).strict().refine(input => Object.values(input).some(v => v !== undefined), 'Nothing to update.');

async function ownedDoctor(staffId: string) {
  const staff = await prisma.staffProfile.findUnique({ where: { id: staffId }, include: { doctorProfile: true } });
  if (!staff || staff.staffType !== 'DOCTOR' || !staff.doctorProfile) {
    throw new NotFoundError('Doctor profile not found.');
  }
  return staff.doctorProfile;
}

export async function getDoctorFees(staffId: string) {
  const doctor = await ownedDoctor(staffId);
  return { pricing: doctorPricing(doctor), requests: await prisma.doctorFeeRequest.findMany({
    where: { doctorProfileId: doctor.id }, orderBy: { createdAt: 'desc' }, take: 20,
  }) };
}

export async function requestDoctorFees(staffId: string, body: unknown) {
  const input = doctorFeeRequestSchema.parse(body);
  const doctor = await ownedDoctor(staffId);
  const current = doctorPricing(doctor);
  if (input.homeConsultationFee === current.home.doctorFee && input.videoConsultationFee === current.video.doctorFee) {
    throw new BadRequestError('Enter a different home or video fee to request a change.');
  }
  try {
    // A partial unique index prevents simultaneous requests from creating two reviews.
    return await prisma.doctorFeeRequest.create({ data: { ...input, doctorProfileId: doctor.id } });
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') {
      throw new ConflictError('Your fee request is already under review.');
    }
    throw error;
  }
}

export async function reviewDoctorFees(adminId: string, userId: string, requestId: string, decision: 'APPROVED' | 'REJECTED', reviewNote?: string) {
  const staff = await prisma.staffProfile.findUnique({ where: { userId }, include: { doctorProfile: true } });
  if (!staff || staff.staffType !== 'DOCTOR' || !staff.doctorProfile) throw new NotFoundError('Doctor profile not found.');
  const doctorId = staff.doctorProfile.id;
  return prisma.$transaction(async tx => {
    const request = await tx.doctorFeeRequest.findFirst({ where: { id: requestId, doctorProfileId: doctorId } });
    if (!request) throw new NotFoundError('Fee request not found for this doctor.');
    const changed = await tx.doctorFeeRequest.updateMany({
      where: { id: requestId, doctorProfileId: doctorId, status: 'PENDING' },
      data: { status: decision, reviewNote, reviewedBy: adminId, reviewedAt: new Date() },
    });
    if (!changed.count) throw new ConflictError('This fee request has already been reviewed.');
    if (decision === 'APPROVED') {
      await tx.doctorProfile.update({ where: { id: doctorId }, data: {
        homeConsultationFee: request.homeConsultationFee,
        videoConsultationFee: request.videoConsultationFee,
      } });
    }
    return { ...request, status: decision };
  });
}
