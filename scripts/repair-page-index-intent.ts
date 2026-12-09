/**
 * Finds custom pages whose search-indexing intent was latched by the old editor
 * (see src/modules/website/index-intent-repair.ts), and optionally repairs them.
 *
 *   npx tsx scripts/repair-page-index-intent.ts
 *       Dry run. Reads only. Prints every page held back by its intent with a
 *       verdict, and writes the full plan to page-index-intent-plan.json.
 *
 *   npx tsx scripts/repair-page-index-intent.ts --apply --confirm-db=<database>
 *       Repairs the pages judged `latched`. <database> must be the database
 *       name in DATABASE_URL, so a run cannot land on the wrong one by accident.
 *       Add --only=<id>,<id> to repair just those pages from the plan.
 *
 * `chosen` and `review` pages are never changed. Each repaired page gets a
 * revision labelled "Before index-intent repair" to restore from.
 */
import fs from 'node:fs';
import prisma from '../src/utils/prisma';
import { applyIntentRepair, planIntentRepair, type PageFinding } from '../src/modules/website/index-intent-repair';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const value = (name: string) => flag(name)?.split('=').slice(1).join('=');

function databaseName(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').pathname.replace(/^\//, '');
  } catch {
    return '';
  }
}

function describe(f: PageFinding): string {
  const part = (label: string, x?: PageFinding['robots']) =>
    x ? `${label}: ${x.verdict.toUpperCase()} (${String(x.current)}${x.restoreTo !== undefined ? ` -> ${String(x.restoreTo)}` : ''}) ${x.reason}` : '';
  return [
    `${f.slug}  [${f.status}, score ${f.seoScore}]  ${f.id}`,
    part('  robots ', f.robots),
    part('  sitemap', f.sitemap),
  ].filter(Boolean).join('\n');
}

async function main() {
  const apply = !!flag('apply');
  const db = databaseName();
  if (apply && value('confirm-db') !== db) {
    console.error(`Refusing to write: pass --confirm-db=${db || '<database>'} to confirm the target database.`);
    process.exit(2);
  }

  const plan = await planIntentRepair();
  const out = value('out') ?? 'page-index-intent-plan.json';
  fs.writeFileSync(out, JSON.stringify({ database: db, generatedAt: new Date().toISOString(), plan }, null, 2));

  const count = (field: 'robots' | 'sitemap', v: string) => plan.filter((f) => f[field]?.verdict === v).length;
  for (const f of plan) console.log(describe(f) + '\n');
  console.log(`Database: ${db}`);
  console.log(`Pages held back by their intent: ${plan.length}`);
  for (const field of ['robots', 'sitemap'] as const) {
    console.log(`  ${field}: ${count(field, 'latched')} latched, ${count(field, 'chosen')} chosen, ${count(field, 'review')} review`);
  }
  console.log(`Plan written to ${out}`);

  if (!apply) {
    console.log('\nDry run: nothing was changed. Re-run with --apply --confirm-db=<database> to repair the latched pages.');
    return;
  }

  const only = value('only')?.split(',').map((s) => s.trim()).filter(Boolean);
  const results = await applyIntentRepair(plan, { only });
  for (const r of results) {
    console.log(`${r.outcome.toUpperCase()}  ${r.slug}  ${r.detail}${r.robots ? `  now serving ${r.robots}, sitemap ${r.includeInSitemap}` : ''}`);
  }
  console.log(`\nRepaired ${results.filter((r) => r.outcome === 'repaired').length}, skipped ${results.filter((r) => r.outcome === 'skipped').length}.`);
  console.log('Live pages pick this up on their next revalidation (pages 5 min, sitemap 15 min).');
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  // Importing the website service brings its Redis client along, which would
  // otherwise keep reconnecting and hold the process open.
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(process.exitCode ?? 0);
  });
