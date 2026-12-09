/**
 * READ-ONLY. Confirms the seeded data is present and shaped the way the apps
 * read it — not just that rows exist, but that the fields the clients rely on
 * are populated.
 */
import { PrismaClient, Role } from '@prisma/client';

const prisma = new PrismaClient();

(async () => {
  const [appServices, nursing, admins, patients, staff] = await Promise.all([
    prisma.appServiceCategory.findMany({ where: { isActive: true }, orderBy: { order: 'asc' } }),
    prisma.nursingService.findMany({ where: { isActive: true } }),
    prisma.user.count({ where: { role: Role.ADMIN } }),
    prisma.user.count({ where: { role: Role.PATIENT } }),
    prisma.staffProfile.findMany({ include: { user: { select: { name: true } } } }),
  ]);

  console.log('=== User app: home service grid (app_service_categories) ===');
  console.log(`  ${appServices.length} active`);
  for (const s of appServices) {
    const ok = s.image && s.color && s.bg;
    console.log(`   ${ok ? 'OK ' : 'INCOMPLETE'} ${String(s.order).padStart(2)}. ${s.title.replace(/\n/g, ' ')}`);
  }

  console.log('\n=== User app: home care services (nursing_services) ===');
  console.log(`  ${nursing.length} active`);
  for (const n of nursing) {
    // The detail screen renders all of these; a null here is a blank section.
    const complete = [n.aboutText, n.bulletPoints, n.badges, n.whoIsItFor, n.faqs, n.benefits, n.whatsIncluded]
      .every((f) => f !== null && f !== undefined);
    console.log(
      `   ${complete ? 'OK ' : 'PARTIAL'} ${n.name.padEnd(26)} ${n.type.padEnd(10)} base ₹${n.basePrice ?? '-'}`,
    );
  }

  console.log('\n=== Accounts ===');
  console.log(`  admins   ${admins}`);
  console.log(`  patients ${patients}`);
  console.log(`  staff    ${staff.length}`);
  for (const s of staff) {
    console.log(
      `   ${s.staffType.padEnd(16)} ${s.user.name.padEnd(18)} ${s.verificationStatus.padEnd(9)} online=${s.isOnline} radius=${s.serviceRadiusKm}km`,
    );
  }

  const problems: string[] = [];
  if (appServices.length === 0) problems.push('no app service categories');
  if (nursing.length === 0) problems.push('no nursing services');
  if (admins !== 1) problems.push(`expected exactly 1 admin, found ${admins}`);
  if (patients < 2) problems.push('fewer than 2 patients');
  if (staff.some((s) => s.verificationStatus !== 'APPROVED')) problems.push('a provider is not APPROVED');
  if (staff.some((s) => s.latitude == null || s.longitude == null)) problems.push('a provider has no location');

  console.log(problems.length ? `\nPROBLEMS: ${problems.join('; ')}` : '\nAll checks passed.');
  await prisma.$disconnect();
  if (problems.length) process.exit(1);
})();
