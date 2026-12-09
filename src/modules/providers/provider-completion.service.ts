import { lockProvider, recordProviderRequest, flushProviderRequestAlerts } from './provider-requests.service';
import { z } from 'zod';
import prisma from '../../utils/prisma';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { missingProviderProfileFields } from './provider-profile-policy';
import { recoverApprovedDoctorRegistration } from './doctor-registration-recovery';

const text = z.string().trim().min(1);
export const completionSchema = z.object({ body: z.object({
  name: text, phone: text, addressText: text, bio: z.string().trim().max(2000).optional(),
  gender: text.optional(), dob: z.string().optional(),
  specialityId: z.string().uuid().optional(), medicalCouncilRegNo: text.optional(), clinicName: text.optional(),
  nursingCouncilRegNo: text.optional(), physioCouncilRegNo: text.optional(),
  experienceYears: z.coerce.number().int().min(0).max(80).optional(),
  educations: z.array(z.object({ degreeName: text, universityName: text, yearOfCompletion: text, type: text })).default([]),
  documents: z.array(z.object({ documentType: text, fileUrl: z.string().url() })).default([]),
  companyName: text.optional(), businessType: text.optional(), taxId: text.optional(),
}) });

async function ownedProfile(userId: string) {
  const staff = await prisma.staffProfile.findUnique({ where: { userId },
    include: { user: { select: { name: true, phone: true, status: true } }, documents: true, educations: true, doctorProfile: true } });
  if (staff) {
    if (await recoverApprovedDoctorRegistration(staff)) return ownedProfile(userId);
    return { staff, vendor: null };
  }
  const vendor = await prisma.vendorProfile.findUnique({ where: { userId },
    include: { user: { select: { name: true, phone: true, status: true } } } });
  if (!vendor) throw new NotFoundError('Provider profile not found');
  return { staff: null, vendor };
}
function draft(raw: string | null): Record<string, any> {
  try { const parsed = JSON.parse(raw || '{}'); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; }
  catch { return {}; }
}
function vendorMissing(v: any): string[] {
  return [['name', v.user.name], ['phone number', v.user.phone], ['company name', v.companyName],
    ['business type', v.businessType], ['address', v.address], ['tax ID', v.taxId]]
    .filter(([, value]) => typeof value !== 'string' || !value.trim()).map(([label]) => label);
}
export class ProviderCompletionService {
  static async get(userId: string) {
    const { staff, vendor } = await ownedProfile(userId);
    if (staff) {
      const registration = draft(staff.registrationData);
      const missingFields = missingProviderProfileFields(staff);
      return { role: staff.staffType, missingFields, isComplete: !missingFields.length,
        approved: staff.verificationStatus === 'APPROVED',
        verificationStatus: staff.verificationStatus, rejectionReason: staff.rejectionReason,
        profile: { name: staff.user.name, phone: staff.user.phone, addressText: staff.addressText, bio: staff.bio,
          gender: staff.gender, dob: staff.dob?.toISOString(),
          nursingCouncilRegNo: registration.nursingCouncilRegNo, physioCouncilRegNo: registration.physioCouncilRegNo,
          experienceYears: registration.experienceYears ?? staff.doctorProfile?.experienceYears,
          specialityId: staff.doctorProfile?.specialityId, medicalCouncilRegNo: staff.doctorProfile?.medicalCouncilRegNo,
          clinicName: staff.doctorProfile?.clinicName,
          educations: staff.educations, documents: staff.documents } };
    }
    const missingFields = vendorMissing(vendor);
    return { role: 'VENDOR', missingFields, isComplete: !missingFields.length,
      approved: vendor!.approvalStatus === 'APPROVED', approvalStatus: vendor!.approvalStatus, profile: { name: vendor!.user.name, phone: vendor!.user.phone,
        addressText: vendor!.address, companyName: vendor!.companyName, businessType: vendor!.businessType, taxId: vendor!.taxId } };
  }
  static async submit(userId: string, input: unknown) {
    const data = completionSchema.parse({ body: input }).body;
    const { staff, vendor } = await ownedProfile(userId);
    const registeredPhone = staff?.user.phone ?? vendor!.user.phone;
    if (registeredPhone && registeredPhone !== data.phone) throw new BadRequestError('Use your registered phone number. Contact support to change it.');
    if (staff) {
      const registration = { ...draft(staff.registrationData), ...data,
        address: { label: 'Work', text: data.addressText }, basicDetails: { gender: data.gender, dob: data.dob } };
      const dob = data.dob ? new Date(data.dob) : null;
      if (dob && (!Number.isFinite(dob.getTime()) || dob > new Date())) throw new BadRequestError('Enter a valid date of birth.');
      const doctor = { specialityId: data.specialityId ?? null, medicalCouncilRegNo: data.medicalCouncilRegNo ?? null, clinicName: data.clinicName ?? null };
      const missing = missingProviderProfileFields({ ...staff, user: { ...staff.user, name: data.name, phone: data.phone },
        addressText: data.addressText, gender: data.gender ?? null, dob, registrationData: JSON.stringify(registration),
        educations: data.educations, documents: data.documents, doctorProfile: staff.staffType === 'DOCTOR' ? doctor : null });
      if (missing.length) throw new BadRequestError(`Complete all required fields: ${missing.join(', ')}`);
      if (staff.staffType === 'DOCTOR' && !await prisma.speciality.findUnique({ where: { id: data.specialityId! } })) {
        throw new BadRequestError('Select an available specialty.');
      }
      // Credentials remain subject to the existing admin review requirement.
      await prisma.$transaction(async tx => {
        await lockProvider(tx, staff.id);
        await tx.user.update({ where: { id: userId }, data: { name: data.name, ...(registeredPhone ? {} : { phone: data.phone }) } });
        await tx.staffProfile.update({ where: { id: staff.id }, data: {
          addressText: data.addressText, bio: data.bio, gender: data.gender, dob, registrationData: JSON.stringify(registration),
          verificationStatus: 'PENDING', isOnline: false, allowResubmit: false, rejectionReason: null, rejectionDate: null,
          ...(data.documents.find(d => d.documentType === 'PROFILE_PHOTO') ? { profilePicUrl: data.documents.find(d => d.documentType === 'PROFILE_PHOTO')!.fileUrl } : {}),
          educations: { deleteMany: {}, create: data.educations }, documents: { deleteMany: {}, create: data.documents },
          ...(staff.staffType === 'DOCTOR' ? { doctorProfile: { upsert: { create: doctor, update: doctor } } } : {}),
        } });
        await recordProviderRequest(tx, staff.id, 'PROFILE_COMPLETION');
      });
      void flushProviderRequestAlerts();
    } else {
      const candidate = { ...vendor!, companyName: data.companyName, businessType: data.businessType, address: data.addressText,
        taxId: data.taxId, user: { name: data.name, phone: data.phone } };
      const missing = vendorMissing(candidate);
      if (missing.length) throw new BadRequestError(`Complete all required fields: ${missing.join(', ')}`);
      await prisma.$transaction(async tx => {
        await tx.user.update({ where: { id: userId }, data: { name: data.name, ...(registeredPhone ? {} : { phone: data.phone }) } });
        await tx.vendorProfile.update({ where: { id: vendor!.id }, data: {
          companyName: data.companyName, businessType: data.businessType, address: data.addressText, taxId: data.taxId,
          approvalStatus: 'PENDING',
        } });
      });
    }
    return this.get(userId);
  }
}
