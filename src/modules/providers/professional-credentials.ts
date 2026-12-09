/** Public professional fields only; never return the registration draft itself. */
export function professionalCredentials(staff: any) {
  let draft: any = {};
  try { draft = typeof staff.registrationData === 'string' ? JSON.parse(staff.registrationData) : staff.registrationData ?? {}; } catch {}
  const rawEducations = staff.educations?.length ? staff.educations :
    staff.verificationStatus === 'APPROVED' ? draft?.educations ?? draft?.education ?? [] : [];
  const educations = (Array.isArray(rawEducations) ? rawEducations : [])
    .filter((e: any) => e && typeof e === 'object')
    .map((e: any) => ({ degreeName: String(e.degreeName ?? e.title ?? '').trim(),
      universityName: String(e.universityName ?? e.institution ?? '').trim(),
      yearOfCompletion: String(e.yearOfCompletion ?? e.year ?? ''), type: e.type ?? 'OTHER' }))
    .filter((e: any) => e.degreeName);
  const rawYears = staff.doctorProfile?.experienceYears ?? staff.experienceYears ?? draft?.experienceYears;
  const years = rawYears === null || rawYears === undefined || rawYears === '' ? null : Number(rawYears);
  const experienceYears = years !== null && Number.isInteger(years) && years >= 0 && years <= 80 ? years : null;
  const experience = experienceYears !== null ? `${experienceYears} Years` :
    typeof draft?.experience === 'string' ? draft.experience.trim() : '';
  return { id: staff.id, staffType: staff.staffType, name: staff.user?.name ?? '',
    rating: staff.rating ?? 0, profilePicUrl: staff.profilePicUrl ?? null,
    verificationStatus: staff.verificationStatus, educations,
    qualifications: educations.map((e: any) => e.degreeName), experienceYears, experience,
    completedBookingsCount: 0 };
}
