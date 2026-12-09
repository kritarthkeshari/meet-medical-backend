/**
 * READ-ONLY. Rebuilds the lab home page the way the Flutter app does, so an
 * empty row is caught here rather than on a device.
 *
 * `lab_tests_screen.dart` groups categories into three rows:
 *   Health Concerns   = BY_HEALTH_CONCERN + FULL_BODY_CHECKUP
 *   Browse by Organ   = BROWSE_BY_ORGAN
 *   By Patient Profile= BY_PATIENT_PROFILE
 *
 * and `lab_test_repository.dart` splits tests into checkups
 * (`section == 'FULL_BODY_CHECKUP' || isFeatured`) and individual tests
 * (everything else). Both groupings are reproduced below.
 */
import { LabSection, PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

(async () => {
  const problems: string[] = [];

  const categories = await prisma.labCategory.findMany({
    where: { isActive: true },
    include: { tests: { where: { isActive: true } } },
    orderBy: { order: 'asc' },
  });

  const rows: [string, LabSection[]][] = [
    ['Health Concerns', [LabSection.BY_HEALTH_CONCERN, LabSection.FULL_BODY_CHECKUP]],
    ['Browse by Organ', [LabSection.BROWSE_BY_ORGAN]],
    ['By Patient Profile', [LabSection.BY_PATIENT_PROFILE]],
  ];

  console.log('=== Home page rows (as the app builds them) ===');
  for (const [label, sections] of rows) {
    const inRow = categories.filter((c) => sections.includes(c.section));
    console.log(`\n  ${label}  (${inRow.length} chips)`);
    for (const c of inRow) {
      console.log(`    ${c.name.padEnd(22)} ${String(c.tests.length).padStart(2)} test(s)  ${c.bgColor}`);
      if (c.tests.length === 0) problems.push(`category "${c.name}" has no tests — its chip opens an empty list`);
    }
    if (inRow.length === 0) problems.push(`home row "${label}" is empty`);
  }

  // The two listings on the lab screen.
  const all = await prisma.labTest.findMany({
    where: { isActive: true },
    include: { category: true },
  });
  const checkups = all.filter((t) => t.category?.section === LabSection.FULL_BODY_CHECKUP || t.isFeatured);
  const individual = all.filter((t) => !(t.category?.section === LabSection.FULL_BODY_CHECKUP || t.isFeatured));

  console.log(`\n=== Listings ===`);
  console.log(`  health checkups   ${checkups.length}`);
  console.log(`  individual tests  ${individual.length}`);
  if (checkups.length === 0) problems.push('no health checkups — the top carousel would be empty');
  if (individual.length === 0) problems.push('no individual tests');

  // Fields the detail page renders; a null is a blank section, not an error.
  console.log('\n=== Detail-page completeness ===');
  for (const t of all) {
    const missing: string[] = [];
    if (!t.about) missing.push('about');
    if (!t.fasting) missing.push('fasting');
    if (!t.reportTime) missing.push('reportTime');
    if (!t.sampleType) missing.push('sampleType');
    if (!t.categoryId) missing.push('category');
    const tiers = Array.isArray(t.pricingTiers) ? t.pricingTiers.length : 0;
    const included = Array.isArray(t.includedTests) ? t.includedTests.length : 0;
    if (tiers === 0) missing.push('pricingTiers');
    if (included === 0) missing.push('includedTests');
    if (t.highlights.length === 0) missing.push('highlights');

    if (missing.length) {
      console.log(`  ${t.name.padEnd(38)} MISSING: ${missing.join(', ')}`);
      problems.push(`${t.name}: ${missing.join(', ')}`);
    }
  }
  if (!problems.some((p) => p.includes(':'))) console.log('  all tests complete');

  // Sanity-check the tier maths: more patients must never cost less.
  for (const t of all) {
    const tiers = (t.pricingTiers as { patients: number; price: number }[]) ?? [];
    for (let i = 1; i < tiers.length; i++) {
      if (tiers[i].price <= tiers[i - 1].price) {
        problems.push(`${t.name}: tier ${tiers[i].patients} is not dearer than tier ${tiers[i - 1].patients}`);
      }
    }
  }

  console.log(problems.length ? `\nPROBLEMS (${problems.length}):\n  - ${problems.join('\n  - ')}` : '\nAll checks passed.');
  await prisma.$disconnect();
  if (problems.length) process.exit(1);
})();
