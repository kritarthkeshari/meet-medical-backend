import prisma from '../../utils/prisma';

/** Recover final registration data saved by older apps without submit=true.
 * Only an admin-approved final doctor application qualifies. Once recovered,
 * the stored profile is authoritative, including later admin removals. */
export async function recoverApprovedDoctorRegistration(profile: {
  id: string; staffType: string; verificationStatus: string; registrationData: string | null;
}): Promise<boolean> {
  if (profile.staffType !== 'DOCTOR' || profile.verificationStatus !== 'APPROVED') return false;
  let draft: any;
  try { draft = JSON.parse(profile.registrationData || '{}'); } catch { return false; }
  if (draft?.step !== 3 || draft.registrationSubmitted === true || !Array.isArray(draft.documents)) return false;
  return prisma.$transaction(async tx => {
    const staff = await tx.staffProfile.findUnique({ where: { id: profile.id },
      include: { documents: true, educations: true, doctorProfile: true } });
    if (!staff || staff.verificationStatus !== 'APPROVED' || staff.registrationData !== profile.registrationData) return false;
    const claimed = await tx.staffProfile.updateMany({ where: { id: staff.id,
      verificationStatus: 'APPROVED', registrationData: profile.registrationData },
      data: { registrationData: JSON.stringify({ ...draft, registrationSubmitted: true }) } });
    if (!claimed.count) return false;
    const filled = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
    const documents = draft.documents.filter((doc: any) => doc && filled(doc.documentType) &&
      filled(doc.fileUrl) && /^https?:\/\//.test(doc.fileUrl));
    const educations = Array.isArray(draft.educations) ? draft.educations.filter((edu: any) => edu &&
      [edu.degreeName, edu.universityName, edu.yearOfCompletion, edu.type].every(filled)) : [];
    const date = draft.dob ?? draft.basicDetails?.dob;
    const dob = filled(date) ? new Date(date) : null;
    const address = typeof draft.address === 'string' ? draft.address : draft.address?.text;
    const doctor = {
      specialityId: staff.doctorProfile?.specialityId || (filled(draft.specialityId) ? draft.specialityId : undefined),
      medicalCouncilRegNo: staff.doctorProfile?.medicalCouncilRegNo || (filled(draft.medicalCouncilRegNo) ? draft.medicalCouncilRegNo : undefined),
      clinicName: staff.doctorProfile?.clinicName || (filled(draft.clinicName) ? draft.clinicName : undefined),
    };
    await tx.staffProfile.update({ where: { id: staff.id }, data: {
      registrationData: JSON.stringify({ ...draft, registrationSubmitted: true }),
      ...(filled(staff.addressText) ? {} : { addressText: filled(address) ? address : undefined }),
      ...(filled(staff.gender) ? {} : { gender: draft.gender || draft.basicDetails?.gender }),
      ...(staff.dob || !dob || !Number.isFinite(dob.getTime()) || dob > new Date() ? {} : { dob }),
      ...(staff.profilePicUrl ? {} : { profilePicUrl: documents.find((doc: any) => doc.documentType === 'PROFILE_PHOTO')?.fileUrl }),
      ...(staff.bio || !filled(draft.bio) ? {} : { bio: draft.bio }),
      ...(staff.documents.length || !documents.length ? {} : { documents: { create: documents.map((doc: any) => ({ documentType: doc.documentType, fileUrl: doc.fileUrl })) } }),
      ...(staff.educations.length || !educations.length ? {} : { educations: { create: educations.map((edu: any) => ({ degreeName: edu.degreeName, universityName: edu.universityName, yearOfCompletion: edu.yearOfCompletion, type: edu.type })) } }),
      doctorProfile: { upsert: { create: doctor, update: doctor } },
    } });
    return true;
  });
}
