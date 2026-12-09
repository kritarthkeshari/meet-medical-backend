/**
 * Finds and repairs custom pages whose indexing intent was latched.
 *
 * Until the editor started reading `robotsIntent`/`sitemapIntent`, it posted
 * back the *effective* `robots`/`includeInSitemap`. A page saved while the
 * scorer was holding it at NOINDEX_FOLLOW (and out of the sitemap) therefore
 * had that forced value written into its intent, and stayed out of the index
 * after its content was fixed. Before the intent columns existed the same thing
 * happened to `robots` itself, and migration 20260909120000 then copied some of
 * those latched values into `robotsIntent`.
 *
 * A latched NOINDEX and one an admin chose look identical on the row. What
 * separates them is history: `updatePage` snapshots the whole row before every
 * edit, so for each page we can find the save at which the current NOINDEX
 * (or sitemap opt-out) began and ask what the page looked like then.
 *
 *  - The save copied the value the scorer was forcing at that moment
 *    → latched. The editor's dropdown showed the forced value, so the admin
 *      could not have expressed anything else by leaving it alone.
 *  - The value appeared while the page was passing its checks, or it is one
 *    the scorer never produces (NOINDEX_NOFOLLOW)
 *    → chosen. Left alone.
 *  - The history does not reach far enough back to tell
 *    → review. Never changed automatically.
 *
 * Nothing here writes unless `applyIntentRepair` is called.
 */
import { Prisma, RobotsDirective } from '@prisma/client';
import prisma from '../../utils/prisma';
import { updatePage } from './website.service';

const INTENT_MIGRATION = '20260909120000_add_page_index_intent';
/// Used when the migrations table has no record of it (applied by hand).
const INTENT_MIGRATION_FALLBACK = new Date('2026-09-09T12:00:00Z');

export type Verdict = 'latched' | 'chosen' | 'review';

export interface FieldFinding {
  verdict: Verdict;
  /// What the field is now.
  current: RobotsDirective | boolean;
  /// What it goes back to when the verdict is `latched`.
  restoreTo?: RobotsDirective | boolean;
  /// When the current value began, as far as history shows.
  since?: string;
  reason: string;
}

export interface PageFinding {
  id: string;
  slug: string;
  title: string;
  status: string;
  seoScore: number;
  updatedAt: string;
  robots?: FieldFinding;
  sitemap?: FieldFinding;
}

/// One version of the page: a revision snapshot, or the live row at the end.
interface State {
  at: Date;
  hasIntent: boolean;
  robots: RobotsDirective;
  includeInSitemap: boolean;
  robotsIntent?: RobotsDirective;
  sitemapIntent?: boolean;
  seoScore: number;
  seoIssues: unknown;
  title: string;
  slug: string;
}

const isNoindex = (r?: RobotsDirective | string) => typeof r === 'string' && r.startsWith('NOINDEX');

function toState(raw: Record<string, any>, at: Date): State {
  const hasIntent = raw.robotsIntent !== undefined && raw.robotsIntent !== null;
  return {
    at,
    hasIntent,
    robots: raw.robots,
    includeInSitemap: raw.includeInSitemap !== false,
    robotsIntent: hasIntent ? raw.robotsIntent : undefined,
    sitemapIntent: hasIntent ? raw.sitemapIntent !== false : undefined,
    seoScore: Number(raw.seoScore ?? 0),
    seoIssues: raw.seoIssues,
    title: String(raw.title ?? ''),
    slug: String(raw.slug ?? ''),
  };
}

/// Would the scorer have let this version into the index? Read off what it
/// stored at the time, against today's threshold.
function wasIndexable(s: State, minScore: number): boolean {
  const checks = Array.isArray(s.seoIssues) ? (s.seoIssues as { blocksIndexing?: boolean; state?: string }[]) : [];
  return !checks.some((c) => c?.blocksIndexing && c?.state === 'FAIL') && s.seoScore >= minScore;
}

/**
 * The two fields differ only in what "held back" and "requested" mean, so the
 * walk is shared. Before the intent columns, the effective column was all
 * there was, and it carried the latch.
 */
interface FieldSpec {
  name: 'robots' | 'sitemap';
  /// Is this version asking to be held back?
  heldBack: (s: State) => boolean;
  /// What the version asked for.
  requested: (s: State) => RobotsDirective | boolean;
  /// What the version actually served.
  effective: (s: State) => RobotsDirective | boolean;
  /// The value the scorer forces on a page that fails its checks.
  forced: RobotsDirective | boolean;
  /// Restore value when nothing earlier says what was asked for.
  fallback: RobotsDirective | boolean;
}

const ROBOTS: FieldSpec = {
  name: 'robots',
  heldBack: (s) => isNoindex(s.hasIntent ? s.robotsIntent : s.robots),
  requested: (s) => (s.hasIntent ? s.robotsIntent! : s.robots),
  effective: (s) => s.robots,
  forced: RobotsDirective.NOINDEX_FOLLOW,
  fallback: RobotsDirective.INDEX_FOLLOW,
};

const SITEMAP: FieldSpec = {
  name: 'sitemap',
  heldBack: (s) => (s.hasIntent ? s.sitemapIntent === false : !s.includeInSitemap),
  requested: (s) => (s.hasIntent ? s.sitemapIntent! : s.includeInSitemap),
  effective: (s) => s.includeInSitemap,
  forced: false,
  fallback: true,
};

interface PageHistory {
  id: string;
  createdAt: Date;
  states: State[]; // oldest first, live row last
}

function judgeField(
  spec: FieldSpec,
  page: PageHistory,
  minScore: number,
  migratedAt: Date,
): FieldFinding | undefined {
  const { states } = page;
  const live = states[states.length - 1];
  if (!spec.heldBack(live)) return undefined;

  const current = spec.requested(live);
  // Walk back to the first version of the run that ends at the live row.
  let start = states.length - 1;
  while (start > 0 && spec.heldBack(states[start - 1])) start--;
  const first = states[start];
  const prev = start > 0 ? states[start - 1] : undefined;
  // A snapshot is stamped when it was replaced, so a version began when the
  // one before it was snapshotted, or when the page was created.
  const since = (prev ? prev.at : page.createdAt).toISOString();

  if (current !== spec.forced) {
    return { verdict: 'chosen', current, since, reason: `${String(current)} is never set by the scorer, so an admin chose it.` };
  }

  if (prev) {
    if (first.hasIntent && prev.hasIntent) {
      // The save copied what the page was serving, and what it was serving
      // was not what it had asked for: that is the editor echoing the scorer.
      const prevForced = spec.effective(prev) !== spec.requested(prev);
      if (prevForced && spec.requested(first) === spec.effective(prev)) {
        return {
          verdict: 'latched', current, restoreTo: spec.requested(prev), since,
          reason: 'Saved while the scorer was holding the page back; the editor sent the held-back value as the intent.',
        };
      }
      return { verdict: 'chosen', current, since, reason: 'Changed by an edit while the page was serving what it asked for.' };
    }
    // Before the intent columns (or across the migration): the effective
    // column changed at this save. Forced if the page was failing its checks.
    if (!wasIndexable(first, minScore)) {
      return {
        verdict: 'latched', current, restoreTo: prev.hasIntent ? spec.requested(prev) : spec.effective(prev), since,
        reason: 'Held back by the scorer at this save, before intent was stored separately, and never lifted.',
      };
    }
    return { verdict: 'chosen', current, since, reason: 'Set at a save where the page was passing its checks.' };
  }

  // The run goes back to the oldest version on record.
  if (!first.hasIntent) {
    // Created before the intent columns, and held back from the first save on record.
    if (!wasIndexable(first, minScore)) {
      return {
        verdict: 'latched', current, restoreTo: spec.fallback, since,
        reason: 'Held back by the scorer from its first recorded version, before intent was stored separately.',
      };
    }
    return { verdict: 'review', current, since, reason: 'Held back since its first recorded version, while passing its checks; no earlier history.' };
  }
  if (page.createdAt < migratedAt) {
    // No edit before the migration, so this value was the migration's backfill
    // of a `robots` column whose origin is not on record.
    return { verdict: 'review', current, since, reason: 'Value came from the intent migration and no earlier history exists.' };
  }
  // Created with this intent: either asked for at creation, or copied.
  return { verdict: 'chosen', current, since, reason: 'Created with this setting.' };
}

/// `name-copy`, `name-copy-2`: what duplicatePage names a copy.
const COPY_SLUG = /^(.*)-copy(?:-\d+)?$/;

/**
 * duplicatePage carries the source's intent across, latched or not. A copy
 * whose own history explains nothing inherits its source's verdict, if the
 * source was already latched when the copy was made.
 */
function inheritFromSource(
  finding: FieldFinding,
  page: PageHistory,
  findSource: (slug: string) => { history: PageHistory; finding?: FieldFinding } | undefined,
): FieldFinding {
  if (finding.verdict !== 'chosen' || finding.reason !== 'Created with this setting.') return finding;
  const first = page.states[0];
  const match = COPY_SLUG.exec(first.slug);
  if (!match || !first.title.endsWith(' (Copy)')) return finding;

  const source = findSource(match[1]);
  if (!source?.finding) {
    return { ...finding, verdict: 'review', reason: `Looks like a copy of "${match[1]}", which could not be judged.` };
  }
  if (source.finding.verdict === 'latched' && source.finding.since && new Date(source.finding.since) <= page.createdAt) {
    return {
      ...finding, verdict: 'latched', restoreTo: source.finding.restoreTo,
      reason: `Copied from "${match[1]}" after that page's setting had latched.`,
    };
  }
  if (source.finding.verdict === 'latched') {
    return { ...finding, verdict: 'review', reason: `Copy of "${match[1]}", whose setting latched; the timing does not show which came first.` };
  }
  return { ...finding, reason: `Copied from "${match[1]}", where it was ${source.finding.verdict}.` };
}

async function intentMigrationTime(): Promise<Date> {
  try {
    // A database built with `db push` has no migrations table; asking for it anyway logs an error.
    const [{ present }] = await prisma.$queryRaw<{ present: boolean }[]>(
      Prisma.sql`SELECT to_regclass('"_prisma_migrations"') IS NOT NULL AS present`,
    );
    if (!present) return INTENT_MIGRATION_FALLBACK;
    const rows = await prisma.$queryRaw<{ finished_at: Date | null }[]>(
      Prisma.sql`SELECT finished_at FROM "_prisma_migrations" WHERE migration_name = ${INTENT_MIGRATION} LIMIT 1`,
    );
    return rows[0]?.finished_at ?? INTENT_MIGRATION_FALLBACK;
  } catch {
    return INTENT_MIGRATION_FALLBACK;
  }
}

async function loadHistories(ids?: string[]): Promise<PageHistory[]> {
  const pages = await prisma.customPage.findMany({
    where: ids ? { id: { in: ids } } : undefined,
    orderBy: { createdAt: 'asc' },
  });
  const revisions = await prisma.pageRevision.findMany({
    where: { pageId: { in: pages.map((p) => p.id) } },
    orderBy: { createdAt: 'asc' },
    select: { pageId: true, createdAt: true, snapshot: true },
  });
  const byPage = new Map<string, State[]>();
  for (const r of revisions) {
    const list = byPage.get(r.pageId) ?? [];
    list.push(toState(r.snapshot as Record<string, any>, r.createdAt));
    byPage.set(r.pageId, list);
  }
  return pages.map((p) => ({
    id: p.id,
    createdAt: p.createdAt,
    states: [...(byPage.get(p.id) ?? []), toState(p as unknown as Record<string, any>, p.updatedAt)],
  }));
}

/** Read-only. Every page currently held back by its intent, with a verdict. */
export async function planIntentRepair(): Promise<PageFinding[]> {
  const [settings, migratedAt, histories] = await Promise.all([
    prisma.seoSetting.findFirst(),
    intentMigrationTime(),
    loadHistories(),
  ]);
  const minScore = settings?.minIndexableScore ?? 70;

  const judged = histories.map((h) => ({
    history: h,
    robots: judgeField(ROBOTS, h, minScore, migratedAt),
    sitemap: judgeField(SITEMAP, h, minScore, migratedAt),
  }));
  const bySlug = new Map(judged.map((j) => [j.history.states[j.history.states.length - 1].slug, j]));

  const findings: PageFinding[] = [];
  for (const j of judged) {
    const robots = j.robots && inheritFromSource(j.robots, j.history, (slug) => {
      const s = bySlug.get(slug);
      return s && { history: s.history, finding: s.robots };
    });
    const sitemap = j.sitemap && inheritFromSource(j.sitemap, j.history, (slug) => {
      const s = bySlug.get(slug);
      return s && { history: s.history, finding: s.sitemap };
    });
    if (!robots && !sitemap) continue;
    const live = j.history.states[j.history.states.length - 1];
    findings.push({
      id: j.history.id,
      slug: live.slug,
      title: live.title,
      status: '',
      seoScore: live.seoScore,
      updatedAt: live.at.toISOString(),
      robots,
      sitemap,
    });
  }

  // Status for the report, without widening State.
  const statuses = await prisma.customPage.findMany({
    where: { id: { in: findings.map((f) => f.id) } },
    select: { id: true, status: true },
  });
  const statusOf = new Map(statuses.map((s) => [s.id, s.status]));
  for (const f of findings) f.status = statusOf.get(f.id) ?? '';
  return findings;
}

export interface RepairResult {
  id: string;
  slug: string;
  outcome: 'repaired' | 'skipped';
  detail: string;
  robots?: RobotsDirective;
  includeInSitemap?: boolean;
}

/**
 * Restores the intent of every `latched` field in the plan, and lets the
 * scorer decide the effective values again. Goes through updatePage, so each
 * repaired page gets a revision to undo from, labelled as this repair.
 *
 * A page edited since the plan was made is skipped rather than overwritten.
 */
export async function applyIntentRepair(
  plan: PageFinding[],
  options: { only?: string[] } = {},
): Promise<RepairResult[]> {
  const results: RepairResult[] = [];
  for (const finding of plan) {
    if (options.only && !options.only.includes(finding.id)) continue;
    const input: { robots?: RobotsDirective; includeInSitemap?: boolean } = {};
    if (finding.robots?.verdict === 'latched') input.robots = finding.robots.restoreTo as RobotsDirective;
    if (finding.sitemap?.verdict === 'latched') input.includeInSitemap = finding.sitemap.restoreTo as boolean;
    if (input.robots === undefined && input.includeInSitemap === undefined) continue;

    const row = await prisma.customPage.findUnique({ where: { id: finding.id }, select: { updatedAt: true, updatedById: true } });
    if (!row || row.updatedAt.toISOString() !== finding.updatedAt) {
      results.push({ id: finding.id, slug: finding.slug, outcome: 'skipped', detail: 'Changed since the plan was made; plan again.' });
      continue;
    }

    const startedAt = new Date();
    // The last editor stays the last editor: this is a correction, not an edit.
    const { page } = await updatePage(finding.id, input, row.updatedById ?? undefined);
    await prisma.pageRevision.updateMany({
      where: { pageId: finding.id, createdAt: { gte: startedAt } },
      data: { label: 'Before index-intent repair', createdById: null },
    });
    results.push({
      id: finding.id, slug: finding.slug, outcome: 'repaired',
      detail: Object.entries(input).map(([k, v]) => `${k} intent -> ${String(v)}`).join(', '),
      robots: page.robots, includeInSitemap: page.includeInSitemap,
    });
  }
  return results;
}
