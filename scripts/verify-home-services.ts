/**
 * READ-ONLY. Checks every home service the way the user app fetches it.
 *
 * `get_nursing_services_usecase.dart` filters on an uppercased `type`, and the
 * four screens ask for QUICK, LONG_TERM, PHYSIOTHERAPY and CARETAKER. A service
 * typed anything else does not error — it just never appears — so the first
 * check is that each of those four calls returns something.
 *
 * The rest is detail-page completeness: a null field renders as a blank
 * section, not a crash, which is exactly the kind of thing that ships unnoticed.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

/// What the app passes to _getNursingServices(), and how the use case matches.
const APP_FILTERS: Record<string, string[]> = {
  QUICK: ['QUICK', 'QUICK CARE', 'STANDARD'],
  LONG_TERM: ['LONG_TERM', 'LONG-TERM CARE', 'LONG TERM CARE'],
  PHYSIOTHERAPY: ['PHYSIOTHERAPY'],
  CARETAKER: ['CARETAKER'],
};

(async () => {
  const problems: string[] = [];

  const services = await prisma.nursingService.findMany({
    where: { isActive: true },
    include: { carePlans: { where: { isActive: true }, orderBy: { durationDays: 'asc' } } },
    orderBy: { displayOrder: 'asc' },
  });

  console.log('=== What each app screen receives ===');
  for (const [screen, accepted] of Object.entries(APP_FILTERS)) {
    const matched = services.filter((s) => accepted.includes(s.type.toUpperCase()));
    console.log(`\n  _getNursingServices('${screen}')  ->  ${matched.length} service(s)`);
    for (const s of matched) {
      const plans = s.carePlans.length;
      console.log(
        `    ${s.name.padEnd(32)} Rs.${String(s.basePrice ?? '-').padEnd(7)} ${plans ? `${plans} plan(s)` : ''}`,
      );
    }
    if (matched.length === 0) problems.push(`the ${screen} screen would be empty`);
  }

  // Fields the detail page renders. Null here is a blank section on a device.
  console.log('\n=== Detail-page completeness ===');
  let incomplete = 0;
  for (const s of services) {
    const missing: string[] = [];
    if (!s.aboutText) missing.push('aboutText');
    if (!s.bulletPoints) missing.push('bulletPoints');
    if (!s.badges) missing.push('badges');
    if (!s.whoIsItFor) missing.push('whoIsItFor');
    if (!s.serviceDetails) missing.push('serviceDetails');
    if (!s.faqs) missing.push('faqs');
    if (!s.trustAndGuidelines) missing.push('trustAndGuidelines');
    if (!s.benefits) missing.push('benefits');
    if (!s.whatsIncluded) missing.push('whatsIncluded');
    if (!s.iconUrl) missing.push('iconUrl');

    if (missing.length) {
      incomplete++;
      console.log(`  ${s.type.padEnd(14)} ${s.name.padEnd(32)} MISSING: ${missing.join(', ')}`);
      problems.push(`${s.name}: ${missing.join(', ')}`);
    }
  }
  if (incomplete === 0) console.log(`  all ${services.length} services complete`);

  // Duration-priced services need plans, or the long-term picker is empty.
  console.log('\n=== Care plans (duration-priced services) ===');
  for (const s of services) {
    const needsPlans = ['LONG_TERM', 'CARETAKER'].includes(s.type.toUpperCase());
    if (!needsPlans) continue;

    if (s.carePlans.length === 0) {
      console.log(`  ${s.name.padEnd(32)} NO PLANS — the duration picker would be empty`);
      problems.push(`${s.name} is duration-priced but has no care plan`);
      continue;
    }

    console.log(`  ${s.name}`);

    for (const p of s.carePlans) {
      const price = Number(p.price);
      const strike = p.strikePrice ? Number(p.strikePrice) : 0;
      const flags: string[] = [];
      if (strike && strike <= price) flags.push('strike price not above price');
      console.log(
        `    ${String(p.durationDays).padStart(3)}d  ${p.name.padEnd(30)} Rs.${String(price).padEnd(7)}` +
          (flags.length ? `  <-- ${flags.join('; ')}` : ''),
      );
      for (const f of flags) problems.push(`${s.name} / ${p.name}: ${f}`);
    }

    // Compare durations, not individual plans. One duration can hold several
    // plans — a 12-hour and a 24-hour shift, say — and the 24-hour one costing
    // more than the 12-hour one at the same duration is correct, not a slip.
    // So the band of prices offered at each duration is what has to rise.
    const byDuration = new Map<number, number[]>();
    for (const p of s.carePlans) {
      const list = byDuration.get(p.durationDays) ?? [];
      list.push(Number(p.price));
      byDuration.set(p.durationDays, list);
    }
    const durations = [...byDuration.keys()].sort((a, b) => a - b);
    for (let i = 1; i < durations.length; i++) {
      const prev = byDuration.get(durations[i - 1])!;
      const curr = byDuration.get(durations[i])!;
      if (Math.min(...curr) <= Math.min(...prev) || Math.max(...curr) <= Math.max(...prev)) {
        problems.push(
          `${s.name}: ${durations[i]}-day plans are not dearer than ${durations[i - 1]}-day ones`,
        );
      }
    }
  }

  console.log(
    problems.length ? `\nPROBLEMS (${problems.length}):\n  - ${problems.join('\n  - ')}` : '\nAll checks passed.',
  );
  await prisma.$disconnect();
  if (problems.length) process.exit(1);
})();
