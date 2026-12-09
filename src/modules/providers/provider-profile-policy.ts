import { ForbiddenError } from '../../utils/errors';

const filled = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export interface ProviderRegistration {
  staffType: string;
  verificationStatus: string;
  addressText: string | null;
  gender: string | null;
  dob: Date | null;
  registrationData: string | null;
  user: { name: string; phone: string | null };
  documents: { documentType: string; fileUrl: string }[];
  educations: { degreeName: string; universityName: string; yearOfCompletion: string; type: string }[];
  doctorProfile: { specialityId: string | null; medicalCouncilRegNo: string | null; clinicName: string | null } | null;
}

/** Check saved registration fields, never a client-provided completion flag. */
export function missingProviderProfileFields(profile: ProviderRegistration): string[] {
  const missing: string[] = [];
  let draft: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(profile.registrationData || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) draft = parsed;
  } catch { /* Corrupt drafts cannot satisfy required registration fields. */ }

  if (!filled(profile.user.name)) missing.push('name');
  if (!filled(profile.user.phone)) missing.push('phone number');
  if (!filled(profile.addressText)) missing.push('address');

  const clinical = ['DOCTOR', 'NURSE', 'PHYSIOTHERAPIST'].includes(profile.staffType);
  if (clinical || profile.staffType === 'CARETAKER') {
    if (!filled(profile.gender)) missing.push('gender');
    if (clinical && (!profile.dob || !Number.isFinite(profile.dob.getTime()))) missing.push('date of birth');
    if (!profile.educations.length || profile.educations.some(edu =>
      ![edu.degreeName, edu.universityName, edu.yearOfCompletion, edu.type].every(filled))) {
      missing.push('qualifications');
    }
  }

  const requiredDocs = ['PROFILE_PHOTO', 'IDENTITY_PROOF'];
  if (clinical) requiredDocs.push('DEGREE_VERIFICATION');
  switch (profile.staffType) {
    case 'DOCTOR':
      requiredDocs.push('MEDICAL_COUNCIL_REGISTRATION', 'CLINIC_LICENSE');
      if (!filled(profile.doctorProfile?.specialityId)) missing.push('specialty');
      if (!filled(profile.doctorProfile?.medicalCouncilRegNo)) missing.push('medical council registration number');
      if (!filled(profile.doctorProfile?.clinicName)) missing.push('clinic/hospital name');
      break;
    case 'NURSE':
      requiredDocs.push('NURSING_COUNCIL_REGISTRATION', 'ADDRESS_PROOF');
      if (!filled(draft.nursingCouncilRegNo)) missing.push('nursing council registration number');
      break;
    case 'PHYSIOTHERAPIST':
      requiredDocs.push('PHYSIO_COUNCIL_REGISTRATION', 'ADDRESS_PROOF');
      if (!filled(draft.physioCouncilRegNo)) missing.push('physiotherapy council registration number');
      break;
    case 'CARETAKER':
      requiredDocs.push('TRAINING_CERTIFICATE', 'ADDRESS_PROOF');
      break;
    default:
      requiredDocs.push('ADDRESS_PROOF');
  }
  for (const type of requiredDocs) {
    if (!profile.documents.some(doc => doc.documentType === type && filled(doc.fileUrl))) missing.push(type.toLowerCase().replace(/_/g, ' '));
  }
  return missing;
}

export function assertProviderProfileComplete(profile: ProviderRegistration): void {
  const missing = missingProviderProfileFields(profile);
  if (missing.length) {
    throw new ForbiddenError(`Complete your full provider profile before accepting bookings. Missing: ${missing.join(', ')}.`);
  }
  if (profile.verificationStatus !== 'APPROVED') {
    throw new ForbiddenError('Your provider profile must be approved before accepting bookings.');
  }
}

export function assertVendorProfileComplete(profile: {
  companyName: string; businessType: string | null; address: string | null;
  taxId: string | null; approvalStatus: string;
  user: { name: string; phone: string | null; status: string };
}): void {
  if (![profile.companyName, profile.businessType, profile.address, profile.taxId, profile.user.name, profile.user.phone].every(filled)) {
    throw new ForbiddenError('Complete your full business profile before accepting bookings or orders.');
  }
  if (profile.approvalStatus !== 'APPROVED' || !['ACTIVE', 'PENDING'].includes(profile.user.status)) {
    throw new ForbiddenError('Your business profile must be approved and active before accepting bookings or orders.');
  }
}
