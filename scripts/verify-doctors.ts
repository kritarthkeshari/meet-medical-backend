/**
 * READ-ONLY. Walks the joins the apps actually make, rather than counting rows.
 *
 * A doctor row that exists but has no speciality, or a symptom with no doctor
 * behind it, is a dead end in the booking flow — the screen renders and then
 * offers nothing. These checks fail on exactly that.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

(async () => {
  const problems: string[] = [];

  // 1. Speciality → doctors, the "choose a speciality" screen.
  const specialities = await prisma.speciality.findMany({
    where: { isActive: true },
    include: { doctorProfiles: { include: { staffProfile: { include: { user: true } } } } },
    orderBy: { name: 'asc' },
  });

  console.log('=== Speciality -> doctors ===');
  for (const s of specialities) {
    const pageReady = !!(s.aboutText && s.tagline && s.treatments && s.faqs && s.howItWorks);
    console.log(
      `  ${s.name.padEnd(20)} ${String(s.doctorProfiles.length).padStart(2)} doctor(s)   landing page: ${pageReady ? 'complete' : 'INCOMPLETE'}`,
    );
    if (s.doctorProfiles.length === 0) problems.push(`${s.name} has no doctor`);
    if (!pageReady) problems.push(`${s.name} landing page incomplete`);
  }

  // 2. Symptom → doctors, the symptom checker.
  const symptoms = await prisma.symptom.findMany({
    include: { doctorProfiles: { include: { speciality: true } } },
    orderBy: { name: 'asc' },
  });

  console.log('\n=== Symptom -> doctors (symptom checker) ===');
  for (const s of symptoms) {
    const routes = [...new Set(s.doctorProfiles.map((d) => d.speciality?.name).filter(Boolean))];
    console.log(
      `  ${s.name.padEnd(22)} ${String(s.doctorProfiles.length).padStart(2)} doctor(s)  -> ${routes.join(', ') || 'NOWHERE'}`,
    );
    if (s.doctorProfiles.length === 0) problems.push(`symptom "${s.name}" routes to no doctor`);
  }

  // 3. Doctor completeness — the fields the doctor card and profile render.
  const doctors = await prisma.doctorProfile.findMany({
    include: { speciality: true, staffProfile: { include: { user: true } }, symptoms: true },
  });

  console.log('\n=== Doctor profiles ===');
  for (const d of doctors) {
    const missing: string[] = [];
    if (!d.speciality) missing.push('speciality');
    if (!d.consultationFee) missing.push('fee');
    if (!d.experienceYears) missing.push('experience');
    if (d.qualifications.length === 0) missing.push('qualifications');
    if (d.languages.length === 0) missing.push('languages');
    if (d.staffProfile.verificationStatus !== 'APPROVED') missing.push('not APPROVED');
    if (d.symptoms.length === 0) missing.push('no symptoms');

    console.log(
      `  ${d.staffProfile.user.name.padEnd(22)} ${(d.speciality?.name ?? '-').padEnd(18)} ` +
        `${d.experienceYears}y  Rs.${d.consultationFee}  ${d.symptoms.length} symptoms  ` +
        `${missing.length ? 'MISSING: ' + missing.join(', ') : 'complete'}`,
    );
    if (missing.length) problems.push(`${d.staffProfile.user.name}: ${missing.join(', ')}`);
  }

  console.log(
    problems.length ? `\nPROBLEMS (${problems.length}):\n  - ${problems.join('\n  - ')}` : '\nAll checks passed.',
  );
  await prisma.$disconnect();
  if (problems.length) process.exit(1);
})();
