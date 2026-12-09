import { resolveMediaReference, stabilizeSignedMedia } from '../../utils/media-reference';
import {
  ChangeFrequency,
  PageStatus,
  PageType,
  PageVisibility,
  Prisma,
  RobotsDirective,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import config from '../../config';
import logger from '../../utils/logger';
import { isFirstViewToday } from '../../utils/view-dedupe';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { extractBodyText, scorePage, ScoreInput } from './seo.service';
import { nextStoredDefaults, readSections, realReviewsFor, resolvePageSections, type PageSections } from './website.sections';
import {
  CHANGE_FREQUENCY_LABEL,
  PageBlock,
  PageListFilters,
  PageListStats,
  PublicPagePayload,
  RelatedPage,
  SitemapEntry,
} from './website.types';

/**
 * Everything the website-management screens and the public site read and write.
 *
 * Two rules run through all of it:
 *
 *  - **The score is computed here, never accepted from the client.** An admin
 *    screen showing 92/100 means nothing if the number came from the browser.
 *  - **A published URL is never silently broken.** Changing the slug of a live
 *    page writes a 301 from the old path, because the ranking a URL has earned
 *    belongs to the URL.
 */

const SETTINGS_ID = 'default';

export type FooterLink = { label: string; href: string; group: 'SERVICES' | 'COMPANY' | 'SUPPORT'; enabled: boolean; pageId?: string | null; fullUrl?: string | null; useFullUrl?: boolean };

export async function getFooterLinks(): Promise<FooterLink[]> {
  const settings = await getSeoSettings();
  const defaults = settings.pageDefaults;
  const links = defaults && typeof defaults === 'object' && !Array.isArray(defaults) ? defaults.footerLinks : undefined;
  return Array.isArray(links) ? links.filter((item): item is FooterLink =>
    !!item && typeof item === 'object' && !Array.isArray(item) &&
    typeof item.label === 'string' && typeof item.href === 'string' &&
    ['SERVICES', 'COMPANY', 'SUPPORT'].includes(String(item.group)) &&
    typeof item.enabled === 'boolean',
  ) : [];
}

export async function footerLinksConfigured(): Promise<boolean> {
  const settings = await getSeoSettings();
  return !!settings.pageDefaults && typeof settings.pageDefaults === 'object' && !Array.isArray(settings.pageDefaults) && Array.isArray(settings.pageDefaults.footerLinks);
}

export async function updateFooterLinks(links: FooterLink[]): Promise<FooterLink[]> {
  const settings = await getSeoSettings();
  const defaults = settings.pageDefaults && typeof settings.pageDefaults === 'object' && !Array.isArray(settings.pageDefaults)
    ? settings.pageDefaults as Record<string, Prisma.JsonValue> : {};
  await prisma.seoSetting.update({ where: { id: SETTINGS_ID }, data: { pageDefaults: { ...defaults, footerLinks: links } as Prisma.InputJsonValue } });
  return getFooterLinks();
}

// ─── Settings ────────────────────────────────────────────────────────────────

export async function getSeoSettings() {
  const existing = await prisma.seoSetting.findUnique({ where: { id: SETTINGS_ID } });
  if (existing) return existing;
  // Seeded from SITE_URL, not from the column default: the first canonical URL
  // this install writes is permanent as far as search engines are concerned,
  // and correcting one afterwards costs a redirect.
  return prisma.seoSetting.create({ data: { id: SETTINGS_ID, siteUrl: config.SITE_URL } });
}

export async function updateSeoSettings(data: Prisma.SeoSettingUpdateInput) {
  await getSeoSettings();
  return prisma.seoSetting.update({ where: { id: SETTINGS_ID }, data });
}

// ─── Page content defaults ───────────────────────────────────────────────────

export async function getPageDefaults() {
  const settings = await getSeoSettings();
  return {
    contactPhone: settings.contactPhone,
    whatsappNumber: settings.whatsappNumber,
    pageDefaults: readSections(settings.pageDefaults),
  };
}

export async function updatePageDefaults(input: { contactPhone?: string | null; whatsappNumber?: string | null; pageDefaults?: PageSections }) {
  const settings = await getSeoSettings();
  await prisma.seoSetting.update({
    where: { id: SETTINGS_ID },
    data: {
      ...(input.contactPhone !== undefined ? { contactPhone: input.contactPhone || null } : {}),
      ...(input.whatsappNumber !== undefined ? { whatsappNumber: input.whatsappNumber || null } : {}),
      // The editor always sends every section it holds, so one it no longer
      // holds was reset and must stop applying to live pages.
      ...(input.pageDefaults !== undefined
        ? { pageDefaults: nextStoredDefaults(settings.pageDefaults, input.pageDefaults) as Prisma.InputJsonValue }
        : {}),
    },
  });
  return getPageDefaults();
}

// ─── Slugs ───────────────────────────────────────────────────────────────────

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

/**
 * A slug nobody else is using.
 *
 * Suffixes with -2, -3 … rather than a random string: a human-readable URL is
 * worth more than a guaranteed-first-try write, and collisions are rare.
 */
export async function ensureUniqueSlug(desired: string, excludeId?: string): Promise<string> {
  const base = slugify(desired) || 'page';
  let candidate = base;
  let n = 1;

  for (;;) {
    const clash = await prisma.customPage.findFirst({
      where: { slug: candidate, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    if (!clash) return candidate;
    n += 1;
    candidate = `${base}-${n}`;
    if (n > 200) throw new ConflictError('Could not find a free URL for this page.');
  }
}

export async function isSlugAvailable(slug: string, excludeId?: string) {
  const normalised = slugify(slug);
  if (!normalised) return { available: false, slug: normalised, reason: 'Slug is empty.' };

  const clash = await prisma.customPage.findFirst({
    where: { slug: normalised, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { id: true, title: true },
  });
  if (clash) {
    return { available: false, slug: normalised, reason: `Already used by "${clash.title}".` };
  }

  // A slug that collides with a redirect would shadow it and strand the old URL.
  const redirect = await prisma.pageRedirect.findUnique({ where: { fromPath: normalised } });
  if (redirect) {
    return {
      available: false,
      slug: normalised,
      reason: 'A redirect already points away from this URL.',
    };
  }

  return { available: true, slug: normalised };
}

// ─── Auto-generated copy ─────────────────────────────────────────────────────

/**
 * The title, slug and meta the wizard pre-fills on step 1.
 *
 * Only ever a starting point: the uniqueness check in the scorer will reject a
 * set of pages that keep these defaults unedited, which is the intended
 * outcome — the generator gets you to a draft, not to a publishable page.
 */
export async function suggestPageFields(params: {
  type: PageType;
  serviceId?: string | null;
  locationId?: string | null;
  locationIds?: string[] | null;
  /// The page being edited, so its own row does not count as a slug clash.
  pageId?: string | null;
}) {
  const wanted = normaliseLocationIds(params.locationIds, params.locationId);

  const [service, locations, settings] = await Promise.all([
    params.serviceId
      ? prisma.nursingService.findUnique({ where: { id: params.serviceId } })
      : null,
    loadLocationsInOrder(wanted),
    getSeoSettings(),
  ]);

  const serviceName = service?.name?.trim();
  const areas = locations.map(areaNameOf);
  const city = locations[0]?.city?.trim();
  const area = describeAreas(areas, city);

  let title: string;
  let focusKeyword: string;

  // A page covering several areas is titled for all of them, but the focus
  // keyword stays on the first. A phrase naming three places matches nothing
  // anybody types, so scoring against it would be scoring against a search that
  // never happens; the rest of the areas ride on the secondary keywords.
  const primaryArea = areas[0] ?? '';

  if (serviceName && area) {
    title = `${serviceName} in ${area}`;
    focusKeyword = `${serviceName.toLowerCase()} in ${primaryArea.toLowerCase()}`;
  } else if (serviceName) {
    title = serviceName;
    focusKeyword = serviceName.toLowerCase();
  } else if (area) {
    title = `Home Healthcare in ${area}`;
    focusKeyword = `home healthcare in ${primaryArea.toLowerCase()}`;
  } else {
    // Nothing to build a name from. An invented "New Page" here is how pages
    // ended up at /new-page-2, /new-page-3: say nothing, and let the admin's
    // own title decide the URL.
    title = '';
    focusKeyword = '';
  }

  const suffix = settings.defaultTitleSuffix?.trim();
  const seoTitleBase = serviceName && area ? `${title} | Trusted Home Care` : title;
  const seoTitle = !title
    ? ''
    : suffix
      ? `${seoTitleBase} ${suffix}`.slice(0, 60)
      : seoTitleBase.slice(0, 60);

  const metaDescription = serviceName
    ? `Book ${serviceName.toLowerCase()}${area ? ` in ${area}` : ''} by verified healthcare professionals. Safe, hygienic and affordable, available 24/7 with ${settings.siteName}.`
    : settings.defaultMetaDescription || '';

  const slug = title ? await ensureUniqueSlug(title, params.pageId ?? undefined) : '';

  return {
    title,
    slug,
    seoTitle,
    metaDescription: metaDescription.slice(0, 160),
    focusKeyword,
    secondaryKeywords: buildSecondaryKeywords(serviceName, areas, city),
    canonicalUrl: slug ? `${settings.siteUrl.replace(/\/$/, '')}/${slug}` : '',
    schemaType: 'LocalBusiness',
  };
}

/**
 * Secondary keywords across every area the page covers.
 *
 * On a multi-area page these carry the areas the focus keyword had to leave
 * out, and they are the only way the page competes for those searches at all.
 */
function buildSecondaryKeywords(service?: string, areas: string[] = [], city?: string): string[] {
  if (!service) return [];
  const s = service.toLowerCase();
  const out = new Set<string>();
  for (const area of areas) {
    const a = area.toLowerCase();
    out.add(`${s} ${a}`);
    out.add(`home ${s} ${a}`);
    if (areas.length === 1) out.add(`${s} near me ${a}`);
  }
  if (city) out.add(`${s} ${city.toLowerCase()}`);
  out.add(`${s} at home`);
  return [...out].slice(0, 12);
}

// ─── Areas ──────────────────────────────────────────────────────────────

/// "Bhubaneswar - Patia" is one location whose area is "Patia".
function areaNameOf(location: { name: string }): string {
  return location.name.split('-').pop()?.trim() || location.name;
}

/**
 * How a set of areas reads in a title.
 *
 * Past three names a title stops being a title, so the list collapses: to the
 * shared city when every area sits in one, and otherwise to the first two and a
 * count. The slug is built from this as well, which is the other reason it
 * cannot be allowed to grow without limit.
 */
function describeAreas(areas: string[], city?: string): string | undefined {
  if (areas.length === 0) return undefined;
  if (areas.length === 1) return areas[0];
  if (areas.length <= 3) return `${areas.slice(0, -1).join(', ')} & ${areas[areas.length - 1]}`;
  if (city) return city;
  return `${areas[0]}, ${areas[1]} & ${areas.length - 2} More Areas`;
}

/**
 * The areaServed value for a set of areas.
 *
 * One area is emitted as a bare object rather than a single-element array,
 * because that is what every existing page already carries and rewriting them
 * all to arrays would churn the structured data for no gain.
 */
function buildAreaServed(
  areas: { name: string; city: string }[],
): Record<string, unknown> | Record<string, unknown>[] | undefined {
  if (areas.length === 0) return undefined;

  const entries = areas.map((a) => ({ '@type': 'Place', name: `${a.name}, ${a.city}` }));
  if (entries.length === 1) return { '@type': 'City', name: areas[0].city };
  return entries;
}

/// Requested ids, de-duplicated, with the older single-id field folded in.
function normaliseLocationIds(ids?: string[] | null, single?: string | null): string[] {
  const source = ids && ids.length ? ids : single ? [single] : [];
  return [...new Set(source.filter(Boolean))] as string[];
}

/// The locations in the order they were asked for, not the order the database
/// happens to return them in — position 0 is the page's primary area.
async function loadLocationsInOrder(ids: string[]) {
  if (ids.length === 0) return [];
  const rows = await prisma.location.findMany({ where: { id: { in: ids } } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is (typeof rows)[number] => !!r);
}

/**
 * An uploaded file reference as a URL a crawler can fetch.
 *
 * Uploads are stored as bare S3 keys. A key in an `image` field of JSON-LD is
 * not a broken image so much as an invalid document, and Google drops the whole
 * graph rather than the one field, so nothing may reach the schema unresolved.
 */
export function mediaUrl(keyOrUrl?: string | null): string | undefined {
  const value = keyOrUrl?.trim();
  if (!value) return undefined;
  return resolveMediaReference(value, config.MEDIA_CDN_BASE_URL, config.S3_PUBLIC_BASE_URL);
}

// ─── Structured data ─────────────────────────────────────────────────────────

/**
 * The JSON-LD the public page emits.
 *
 * Built server-side and cached on the row so the renderer never has to assemble
 * it, and so what an admin previews is byte-for-byte what ships.
 */
export function buildSchemaJson(page: {
  schemaType?: string | null;
  title: string;
  slug: string;
  metaDescription?: string | null;
  ogImageUrl?: string | null;
  featuredImageUrl?: string | null;
  priceAmount?: Prisma.Decimal | number | null;
  faqs?: { question: string; answer: string }[];
  showBreadcrumb?: boolean;
  /// Slug of the published service-only page, when one exists. Keeps the
  /// BreadcrumbList in the graph identical to the trail drawn on the page.
  serviceHubSlug?: string | null;
  service?: { name: string; description: string | null; rating?: number } | null;
  location?: { name: string; city: string; state: string | null; pincode: string | null } | null;
  /// Every area the page covers, primary first. `location` is its first entry.
  locations?: { name: string; city: string; state: string | null; pincode: string | null }[];
  /// Names of the places added from the map for the "Serving All Across" card.
  extraAreas?: string[];
  siteUrl: string;
  siteName: string;
}): Record<string, unknown> {
  const base = page.siteUrl.replace(/\/$/, '');
  const url = `${base}/${page.slug}`;
  const graph: Record<string, unknown>[] = [];

  const primary: Record<string, unknown> = {
    '@type': page.schemaType || 'LocalBusiness',
    '@id': `${url}#primary`,
    name: page.service ? `${page.siteName} — ${page.title}` : page.title,
    url,
    description: page.metaDescription || undefined,
    image: mediaUrl(page.ogImageUrl) || mediaUrl(page.featuredImageUrl),
  };

  // A PostalAddress holds one locality, so it describes the primary area. Every
  // area the page covers is listed in areaServed instead, which is the field
  // schema.org actually provides for "we work in these places".
  const areas = page.locations?.length ? page.locations : page.location ? [page.location] : [];

  if (page.location) {
    primary.address = {
      '@type': 'PostalAddress',
      addressLocality: page.location.name,
      addressRegion: page.location.city,
      postalCode: page.location.pincode || undefined,
      addressCountry: 'IN',
    };
  }

  const served = buildAreaServed(areas);
  const extraServed = (page.extraAreas ?? []).map((name) => ({ '@type': 'Place', name }));
  if (extraServed.length) primary.areaServed = [...(served ? [served].flat() : []), ...extraServed];
  else if (served) primary.areaServed = served;

  if (page.service) {
    graph.push({
      '@type': 'Service',
      '@id': `${url}#service`,
      name: page.service.name,
      description: page.service.description || page.metaDescription || undefined,
      provider: { '@id': `${url}#primary` },
      areaServed: served,
      offers:
        page.priceAmount != null
          ? {
              '@type': 'Offer',
              price: Number(page.priceAmount).toFixed(2),
              priceCurrency: 'INR',
              availability: 'https://schema.org/InStock',
              url,
            }
          : undefined,
    });
  }

  graph.push(primary);

  const faqs = (page.faqs ?? []).filter((f) => f?.question?.trim() && f?.answer?.trim());
  if (faqs.length > 0) {
    graph.push({
      '@type': 'FAQPage',
      '@id': `${url}#faq`,
      mainEntity: faqs.map((f) => ({
        '@type': 'Question',
        name: f.question,
        acceptedAnswer: { '@type': 'Answer', text: f.answer },
      })),
    });
  }

  if (page.showBreadcrumb !== false) {
    const crumbs = buildBreadcrumb(page, base);
    graph.push({
      '@type': 'BreadcrumbList',
      '@id': `${url}#breadcrumb`,
      itemListElement: crumbs.map((c, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name: c.label,
        // A ListItem may name a step without linking it. Emitting
        // `${base}undefined` instead would put a broken URL in the graph.
        item: c.href ? `${base}${c.href}` : undefined,
      })),
    });
  }

  return { '@context': 'https://schema.org', '@graph': stripUndefined(graph) };
}

/**
 * The trail above the page, and the BreadcrumbList schema built from it.
 *
 * A crumb only carries a link when something is actually served at it. The
 * service crumb used to point at `/services/<service-name>`, a route that does
 * not exist, so every service+location page shipped a 404 in its breadcrumb and
 * handed that same dead URL to Google inside its structured data. A crumb with
 * no href renders as plain text, which is both correct and valid schema.
 */
export function buildBreadcrumb(
  page: {
    title: string;
    slug: string;
    service?: { name: string } | null;
    location?: { name: string } | null;
    /// Slug of a published page covering this service on its own, when one
    /// exists. Supplied by the caller, which is the only thing that can know.
    serviceHubSlug?: string | null;
  },
  _base = '',
): { label: string; href?: string }[] {
  const crumbs: { label: string; href?: string }[] = [{ label: 'Home', href: '/' }];

  if (page.service) {
    crumbs.push({ label: 'Services', href: '/services' });
    crumbs.push({
      label: page.service.name,
      href: page.serviceHubSlug ? `/${page.serviceHubSlug}` : undefined,
    });
  }

  crumbs.push({ label: page.location?.name ?? page.title, href: `/${page.slug}` });
  return crumbs;
}

/**
 * The published page that covers a service on its own, if there is one.
 *
 * That page is the natural parent of every service+location page under it, and
 * linking the crumb to it is the difference between a breadcrumb that builds
 * internal linking and one that points at a 404.
 */
async function findServiceHubSlug(serviceId: string | null | undefined, excludeId?: string) {
  if (!serviceId) return null;
  const hub = await prisma.customPage.findFirst({
    where: {
      serviceId,
      type: PageType.SERVICE,
      status: PageStatus.PUBLISHED,
      visibility: PageVisibility.PUBLIC,
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { slug: true },
    orderBy: { updatedAt: 'desc' },
  });
  return hub?.slug ?? null;
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripUndefined) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
}

// ─── Scoring ─────────────────────────────────────────────────────────────────

/**
 * The body copy of pages this one will be compared against.
 *
 * Siblings are pages sharing a service (the same service in another area) or a
 * location (another service in the same area) — the two axes along which a
 * templated set goes duplicate.
 */
async function loadSiblingBodies(page: {
  id?: string;
  serviceId?: string | null;
  locationId?: string | null;
  locationIds?: string[] | null;
}): Promise<string[]> {
  const areaIds = normaliseLocationIds(page.locationIds, page.locationId);

  const or: Prisma.CustomPageWhereInput[] = [];
  if (page.serviceId) or.push({ serviceId: page.serviceId });
  // Sharing any one area is enough to make two pages neighbours worth comparing.
  // Matching only on the primary would let a page dodge the duplicate check by
  // reordering its areas, which is the cheapest possible evasion.
  if (areaIds.length) {
    or.push({ locationId: { in: areaIds } });
    or.push({ locations: { some: { locationId: { in: areaIds } } } });
  }
  if (or.length === 0) return [];

  const siblings = await prisma.customPage.findMany({
    where: {
      OR: or,
      status: { not: PageStatus.TRASHED },
      ...(page.id ? { id: { not: page.id } } : {}),
    },
    select: {
      shortDescription: true,
      mainDescription: true,
      blocks: true,
      faqs: true,
      highlights: true,
      benefits: true,
      h2Titles: true,
    },
    take: 12,
    orderBy: { updatedAt: 'desc' },
  });

  return siblings.map((s) =>
    extractBodyText({
      title: '',
      slug: '',
      shortDescription: s.shortDescription,
      mainDescription: s.mainDescription,
      blocks: asArray<PageBlock>(s.blocks),
      faqs: asArray(s.faqs),
      highlights: asArray<string>(s.highlights),
      benefits: asArray<string>(s.benefits),
      h2Titles: asArray<string>(s.h2Titles),
    }),
  );
}

function asArray<T>(value: Prisma.JsonValue | null | undefined): T[] {
  return Array.isArray(value) ? (value as unknown as T[]) : [];
}

/** Scores a payload without saving it — what the wizard's live panel calls. */
export async function previewScore(input: {
  id?: string;
  serviceId?: string | null;
  locationId?: string | null;
} & Omit<ScoreInput, 'siblingBodies' | 'minIndexableScore' | 'minIndexableWords'>) {
  const settings = await getSeoSettings();
  const siblingBodies = await loadSiblingBodies(input);
  return scorePage({
    ...input,
    siblingBodies,
    minIndexableScore: settings.minIndexableScore,
    minIndexableWords: settings.minIndexableWords,
  });
}

// ─── Reads ───────────────────────────────────────────────────────────────────

const LIST_SELECT = {
  id: true,
  type: true,
  status: true,
  title: true,
  slug: true,
  seoScore: true,
  seoIssues: true,
  robots: true,
  includeInSitemap: true,
  publishAt: true,
  publishedAt: true,
  createdAt: true,
  updatedAt: true,
  featuredImageUrl: true,
  thumbnailUrl: true,
  service: { select: { id: true, name: true } },
  location: { select: { id: true, name: true, city: true } },
  locations: {
    orderBy: { sortOrder: 'asc' },
    select: { location: { select: { id: true, name: true, city: true } } },
  },
} satisfies Prisma.CustomPageSelect;

export async function listPages(filters: PageListFilters) {
  const settings = await getSeoSettings();
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 10));

  const where: Prisma.CustomPageWhereInput = {};

  // The list never shows trashed pages unless the Trashed tab asks for them.
  if (filters.status) where.status = filters.status;
  else where.status = { not: PageStatus.TRASHED };

  if (filters.type) where.type = filters.type;
  if (filters.serviceId) where.serviceId = filters.serviceId;
  if (filters.locationId) where.locationId = filters.locationId;

  if (filters.search?.trim()) {
    const q = filters.search.trim();
    where.OR = [
      { title: { contains: q, mode: 'insensitive' } },
      { slug: { contains: q, mode: 'insensitive' } },
      { focusKeyword: { contains: q, mode: 'insensitive' } },
      { seoTitle: { contains: q, mode: 'insensitive' } },
    ];
  }

  if (filters.bucket === 'NEEDS_SEO_FIX') where.seoScore = { lt: settings.minIndexableScore };
  if (filters.bucket === 'INDEXED') {
    where.robots = { in: [RobotsDirective.INDEX_FOLLOW, RobotsDirective.INDEX_NOFOLLOW] };
    where.status = PageStatus.PUBLISHED;
    where.includeInSitemap = true;
  }
  if (filters.bucket === 'NOT_INDEXED') {
    where.OR = [
      ...(where.OR ?? []),
      { robots: { in: [RobotsDirective.NOINDEX_FOLLOW, RobotsDirective.NOINDEX_NOFOLLOW] } },
      { includeInSitemap: false },
    ];
  }

  const sortBy = filters.sortBy ?? 'updatedAt';
  const sortDir = filters.sortDir ?? 'desc';
  const orderBy: Prisma.CustomPageOrderByWithRelationInput =
    sortBy === 'views' ? { updatedAt: sortDir } : { [sortBy]: sortDir };

  const [items, total, stats] = await Promise.all([
    prisma.customPage.findMany({
      where,
      select: LIST_SELECT,
      orderBy,
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.customPage.count({ where }),
    computeStats(settings.minIndexableScore),
  ]);

  // Views are aggregated separately so the list query stays a single round trip.
  const views = await recentViewsFor(items.map((i) => i.id));

  return {
    items: items.map((i) => ({ ...withAreas(i), views: views[i.id] ?? 0 })),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    stats,
  };
}

async function computeStats(minScore: number): Promise<PageListStats> {
  const [grouped, needsSeoFix, indexed, notIndexed, avg] = await Promise.all([
    prisma.customPage.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.customPage.count({
      where: { seoScore: { lt: minScore }, status: { not: PageStatus.TRASHED } },
    }),
    prisma.customPage.count({
      where: {
        status: PageStatus.PUBLISHED,
        includeInSitemap: true,
        robots: { in: [RobotsDirective.INDEX_FOLLOW, RobotsDirective.INDEX_NOFOLLOW] },
      },
    }),
    prisma.customPage.count({
      where: {
        status: { not: PageStatus.TRASHED },
        OR: [
          { includeInSitemap: false },
          { robots: { in: [RobotsDirective.NOINDEX_FOLLOW, RobotsDirective.NOINDEX_NOFOLLOW] } },
        ],
      },
    }),
    prisma.customPage.aggregate({
      _avg: { seoScore: true },
      where: { status: { not: PageStatus.TRASHED } },
    }),
  ]);

  const byStatus = (s: PageStatus) => grouped.find((g) => g.status === s)?._count._all ?? 0;

  return {
    total: grouped.reduce((sum, g) => (g.status === PageStatus.TRASHED ? sum : sum + g._count._all), 0),
    published: byStatus(PageStatus.PUBLISHED),
    draft: byStatus(PageStatus.DRAFT),
    scheduled: byStatus(PageStatus.SCHEDULED),
    pendingReview: byStatus(PageStatus.PENDING_REVIEW),
    trashed: byStatus(PageStatus.TRASHED),
    needsSeoFix,
    indexed,
    notIndexed,
    avgSeoScore: Math.round(avg._avg.seoScore ?? 0),
  };
}

/** Views over the last 30 days, keyed by page id. */
async function recentViewsFor(pageIds: string[]): Promise<Record<string, number>> {
  if (pageIds.length === 0) return {};
  const since = new Date();
  since.setDate(since.getDate() - 30);

  const rows = await prisma.pageDailyStat.groupBy({
    by: ['pageId'],
    where: { pageId: { in: pageIds }, date: { gte: since } },
    _sum: { views: true },
  });

  return Object.fromEntries(rows.map((r) => [r.pageId, r._sum.views ?? 0]));
}

/**
 * The service and location lists the create-page wizard picks from.
 *
 * Its own endpoint rather than reusing the admin service/location routes: those
 * return the full management payload, and the wizard only needs an id and a
 * label. Sending a few hundred bytes instead of a few hundred kilobytes matters
 * on a screen that loads it before the operator has typed anything.
 */
export async function getPickerOptions() {
  const [services, locations] = await Promise.all([
    prisma.nursingService.findMany({
      where: { isActive: true },
      select: { id: true, name: true, type: true },
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    }),
    prisma.location.findMany({
      where: { isActive: true },
      select: { id: true, name: true, city: true, state: true },
      orderBy: [{ city: 'asc' }, { name: 'asc' }],
    }),
  ]);
  return { services, locations };
}

/**
 * Turns the join rows into a plain ordered list of areas.
 *
 * Nothing outside this file should have to know a join table exists, and a
 * client receiving `[{ location: {...} }]` would end up unwrapping it in three
 * different places.
 */
/**
 * A page as JSON, rather than as Prisma returns it.
 *
 * `priceAmount` is a Decimal column, and Prisma serialises a Decimal to a
 * *string*. The wizard reads a page, edits a field and posts the whole object
 * back, so a string here fails validation on every keystroke — the live SEO
 * panel silently 400s and sits at zero, and the page cannot be saved at all.
 * The column is money with two decimals; a JSON number holds it exactly.
 */
function serialisePage<T extends { priceAmount?: Prisma.Decimal | number | null }>(page: T) {
  return {
    ...page,
    priceAmount: page.priceAmount === null || page.priceAmount === undefined ? null : Number(page.priceAmount),
  };
}

function withAreas<T extends { locationId?: string | null; locations?: { location: A }[] }, A>(
  page: T,
): Omit<T, 'locations'> & { locations: A[]; locationIds: string[] } {
  const areas = (page.locations ?? []).map((l) => l.location);
  return {
    ...page,
    locations: areas,
    locationIds: areas.map((a) => (a as unknown as { id: string }).id),
  };
}

/// The areas of one page, ordered, for responses whose query did not join them.
async function areasOf(pageId: string) {
  const rows = await prisma.customPageLocation.findMany({
    where: { pageId },
    orderBy: { sortOrder: 'asc' },
    select: { location: { select: { id: true, name: true, city: true, state: true, pincode: true } } },
  });
  return rows.map((r) => r.location);
}

/**
 * The content already written against a service, in the shape a page uses.
 *
 * The service catalogue and the page editor grew up apart and store the same
 * ideas differently: a service FAQ is `{ q, a }`, a page FAQ is
 * `{ question, answer }`; a service inclusion is `{ icon, title }`, a page
 * inclusion is a plain line. Translating here rather than in the browser means
 * one place has to be right, and the admin never sees a raw icon name.
 */
export async function getServiceContent(serviceId: string) {
  const service = await prisma.nursingService.findUnique({
    where: { id: serviceId },
    select: {
      id: true,
      name: true,
      description: true,
      aboutText: true,
      bulletPoints: true,
      badges: true,
      whoIsItFor: true,
      serviceDetails: true,
      faqs: true,
      benefits: true,
      whatsIncluded: true,
    },
  });
  if (!service) throw new NotFoundError('Service not found.');

  return {
    service: { id: service.id, name: service.name },
    aboutText: service.aboutText?.trim() || service.description?.trim() || null,
    highlights: lines(service.bulletPoints),
    badges: lines(service.badges),
    whoIsItFor: lines(service.whoIsItFor),
    benefits: lines(service.benefits),
    whatsIncluded: lines(service.whatsIncluded),
    faqs: serviceFaqs(service.faqs),
    serviceDetails: detailPairs(service.serviceDetails),
  };
}

/**
 * A list of short lines out of whatever the catalogue stored.
 *
 * The same field is a list of strings on one service and a list of
 * `{ icon, title }` on another, so both are accepted rather than making the
 * caller care which.
 */
function lines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => {
      if (typeof v === 'string') return v.trim();
      if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        const title = typeof o.title === 'string' ? o.title.trim() : '';
        const subtitle = typeof o.subtitle === 'string' ? o.subtitle.trim() : '';
        return subtitle ? `${title} — ${subtitle}` : title;
      }
      return '';
    })
    .filter(Boolean);
}

/// Catalogue FAQs use `q`/`a`; pages use `question`/`answer`.
function serviceFaqs(value: unknown): { question: string; answer: string }[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is Record<string, unknown> => !!v && typeof v === 'object')
    .map((o) => ({
      question: String(o.question ?? o.q ?? '').trim(),
      answer: String(o.answer ?? o.a ?? '').trim(),
    }))
    .filter((f) => f.question && f.answer);
}

/// `serviceDetails` is an object of label/value pairs, order not guaranteed.
function detailPairs(value: unknown): { label: string; value: string }[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'string' && v.trim())
    .map(([label, v]) => ({ label, value: String(v).trim() }));
}

export async function getPage(id: string) {
  const page = await prisma.customPage.findUnique({
    where: { id },
    include: {
      service: { select: { id: true, name: true, description: true } },
      location: { select: { id: true, name: true, city: true, state: true, pincode: true } },
      locations: {
        orderBy: { sortOrder: 'asc' },
        select: { location: { select: { id: true, name: true, city: true, state: true, pincode: true } } },
      },
    },
  });
  if (!page) throw new NotFoundError('Page not found.');
  return { ...serialisePage(withAreas(page)), relatedPageIds: await linkIdsOf(id) };
}

// ─── Writes ──────────────────────────────────────────────────────────────────

/** The fields a client may set. Everything else is derived here. */
export interface PageWriteInput {
  type?: PageType;
  title?: string;
  slug?: string;
  serviceId?: string | null;
  locationId?: string | null;
  /// Every area, primary first. Takes precedence over `locationId`.
  locationIds?: string[] | null;
  shortDescription?: string | null;
  mainDescription?: string | null;
  blocks?: PageBlock[];
  highlights?: string[];
  benefits?: string[];
  whatsIncluded?: string[];
  faqs?: { question: string; answer: string }[];
  featuredImageUrl?: string | null;
  featuredImageAlt?: string | null;
  thumbnailUrl?: string | null;
  /// Pages chosen for the "Explore More" strip, in display order.
  relatedPageIds?: string[];
  relatedHeading?: string | null;
  relatedAutoFill?: boolean;
  galleryImages?: { url: string; alt?: string }[];
  videoUrl?: string | null;
  priceAmount?: number | null;
  priceNote?: string | null;
  ctaText?: string | null;
  ctaLink?: string | null;
  showWhatsApp?: boolean;
  sections?: PageSections;
  seoTitle?: string | null;
  metaDescription?: string | null;
  focusKeyword?: string | null;
  secondaryKeywords?: string[];
  h2Titles?: string[];
  h3Titles?: string[];
  canonicalUrl?: string | null;
  robots?: RobotsDirective;
  includeInSitemap?: boolean;
  sitemapPriority?: number;
  changeFrequency?: ChangeFrequency;
  schemaType?: string | null;
  ogTitle?: string | null;
  ogDescription?: string | null;
  ogImageUrl?: string | null;
  template?: string;
  headerStyle?: string;
  footerStyle?: string;
  showBreadcrumb?: boolean;
  customCss?: string | null;
  visibility?: PageVisibility;
  status?: PageStatus;
  publishAt?: Date | null;
}

/**
 * Recomputes the score, the indexing directive and the JSON-LD from whatever
 * the page will look like after this write.
 *
 * `robots` is deliberately forced to NOINDEX when the scorer says the page is
 * not fit to be indexed. An admin can still publish it — it renders, and it
 * serves anyone with the link — but it is not offered to Google as something
 * worth ranking, and it stays out of the sitemap.
 *
 * The `intent` argument is what the admin asked for, which is never the same
 * thing as what the page currently serves. Reading the intent off the stored
 * `robots` column instead would latch: a page tightened to NOINDEX while it was
 * still a stub looks, on the next write, exactly like a page an admin chose to
 * hide, so fixing the content would never bring it back into the index. That is
 * precisely the path the wizard takes, since it saves an empty page on leaving
 * step one.
 */
async function derive(
  merged: Record<string, any>,
  settings: Awaited<ReturnType<typeof getSeoSettings>>,
  pageId?: string,
  intent?: { robots: RobotsDirective; includeInSitemap: boolean },
) {
  const areaIds = normaliseLocationIds(merged.locationIds, merged.locationId);

  const siblingBodies = await loadSiblingBodies({
    id: pageId,
    serviceId: merged.serviceId,
    locationIds: areaIds,
  });

  const report = scorePage({
    title: merged.title ?? '',
    slug: merged.slug ?? '',
    seoTitle: merged.seoTitle,
    metaDescription: merged.metaDescription,
    focusKeyword: merged.focusKeyword,
    secondaryKeywords: merged.secondaryKeywords ?? [],
    h2Titles: merged.h2Titles ?? [],
    shortDescription: merged.shortDescription,
    mainDescription: merged.mainDescription,
    blocks: merged.blocks ?? [],
    faqs: merged.faqs ?? [],
    highlights: merged.highlights ?? [],
    benefits: merged.benefits ?? [],
    featuredImageUrl: merged.featuredImageUrl,
    featuredImageAlt: merged.featuredImageAlt,
    galleryImages: merged.galleryImages ?? [],
    canonicalUrl: merged.canonicalUrl,
    schemaType: merged.schemaType,
    ctaLink: merged.ctaLink,
    siblingBodies,
    minIndexableScore: settings.minIndexableScore,
    minIndexableWords: settings.minIndexableWords,
  });

  const [service, areas] = await Promise.all([
    merged.serviceId
      ? prisma.nursingService.findUnique({
          where: { id: merged.serviceId },
          select: { name: true, description: true },
        })
      : null,
    loadLocationsInOrder(areaIds),
  ]);
  const location = areas[0] ?? null;

  const schemaJson = buildSchemaJson({
    schemaType: merged.schemaType,
    title: merged.title ?? '',
    slug: merged.slug ?? '',
    metaDescription: merged.metaDescription,
    ogImageUrl: merged.ogImageUrl,
    featuredImageUrl: merged.featuredImageUrl,
    priceAmount: merged.priceAmount,
    faqs: merged.faqs ?? [],
    showBreadcrumb: merged.showBreadcrumb,
    serviceHubSlug: await findServiceHubSlug(merged.serviceId, pageId),
    service,
    location,
    locations: areas,
    extraAreas: readSections(merged.sections).areas?.places?.map((place) => place.name),
    siteUrl: settings.siteUrl,
    siteName: settings.siteName,
  });

  // An explicit noindex from an admin is honoured; the scorer can only tighten.
  const wantedRobots = intent?.robots ?? RobotsDirective.INDEX_FOLLOW;
  const wantsIndex =
    wantedRobots === RobotsDirective.INDEX_FOLLOW ||
    wantedRobots === RobotsDirective.INDEX_NOFOLLOW;
  const robots: RobotsDirective = report.indexable
    ? wantedRobots
    : wantsIndex
      ? RobotsDirective.NOINDEX_FOLLOW
      : wantedRobots;

  return {
    seoScore: report.score,
    seoIssues: report.checks as unknown as Prisma.InputJsonValue,
    schemaJson: schemaJson as unknown as Prisma.InputJsonValue,
    /// Resolved, ordered and stripped of ids that no longer exist.
    locationIds: areas.map((a) => a.id),
    robots,
    robotsIntent: wantedRobots,
    includeInSitemap: (intent?.includeInSitemap ?? true) && report.indexable,
    sitemapIntent: intent?.includeInSitemap ?? true,
    report,
  };
}

export async function createPage(input: PageWriteInput, userId?: string) {
  // Never store an expiring signed link: it breaks on the site 15 minutes later.
  input = stabilizeSignedMedia(input, config.MEDIA_CDN_BASE_URL, config.S3_PUBLIC_BASE_URL);
  const settings = await getSeoSettings();

  const suggestions = await suggestPageFields({
    type: input.type ?? PageType.SERVICE_LOCATION,
    serviceId: input.serviceId,
    locationId: input.locationId,
    locationIds: input.locationIds,
  });

  const title = input.title?.trim() || suggestions.title || 'Untitled page';
  const slug = await ensureUniqueSlug(input.slug?.trim() || title);

  const merged = {
    ...input,
    title,
    slug,
    seoTitle: input.seoTitle ?? (suggestions.seoTitle || null),
    metaDescription: input.metaDescription ?? suggestions.metaDescription,
    focusKeyword: input.focusKeyword ?? suggestions.focusKeyword,
    secondaryKeywords: input.secondaryKeywords ?? suggestions.secondaryKeywords,
    canonicalUrl: input.canonicalUrl ?? `${settings.siteUrl.replace(/\/$/, '')}/${slug}`,
    schemaType: input.schemaType ?? suggestions.schemaType,
  };

  const derived = await derive(merged, settings, undefined, {
    robots: input.robots ?? RobotsDirective.INDEX_FOLLOW,
    includeInSitemap: input.includeInSitemap ?? true,
  });

  const created = await prisma.customPage.create({
    data: {
      type: input.type ?? PageType.SERVICE_LOCATION,
      status: input.status ?? PageStatus.DRAFT,
      title,
      slug,
      serviceId: input.serviceId ?? null,
      // The primary area, and the join rows for every area including it.
      locationId: derived.locationIds[0] ?? null,
      locations: {
        create: derived.locationIds.map((locationId, sortOrder) => ({ locationId, sortOrder })),
      },
      shortDescription: merged.shortDescription ?? null,
      mainDescription: merged.mainDescription ?? null,
      blocks: (input.blocks ?? []) as unknown as Prisma.InputJsonValue,
      highlights: (input.highlights ?? []) as unknown as Prisma.InputJsonValue,
      benefits: (input.benefits ?? []) as unknown as Prisma.InputJsonValue,
      whatsIncluded: (input.whatsIncluded ?? []) as unknown as Prisma.InputJsonValue,
      faqs: (input.faqs ?? []) as unknown as Prisma.InputJsonValue,
      featuredImageUrl: input.featuredImageUrl ?? null,
      featuredImageAlt: input.featuredImageAlt ?? null,
      thumbnailUrl: input.thumbnailUrl ?? null,
      relatedHeading: input.relatedHeading ?? null,
      relatedAutoFill: input.relatedAutoFill ?? true,
      galleryImages: (input.galleryImages ?? []) as unknown as Prisma.InputJsonValue,
      videoUrl: input.videoUrl ?? null,
      priceAmount: input.priceAmount ?? null,
      priceNote: input.priceNote ?? null,
      ctaText: input.ctaText ?? 'Book Now',
      ctaLink: input.ctaLink ?? null,
      showWhatsApp: input.showWhatsApp ?? true,
      sections: (input.sections ?? {}) as Prisma.InputJsonValue,
      seoTitle: merged.seoTitle,
      metaDescription: merged.metaDescription,
      focusKeyword: merged.focusKeyword,
      secondaryKeywords: (merged.secondaryKeywords ?? []) as unknown as Prisma.InputJsonValue,
      h2Titles: (input.h2Titles ?? []) as unknown as Prisma.InputJsonValue,
      h3Titles: (input.h3Titles ?? []) as unknown as Prisma.InputJsonValue,
      canonicalUrl: merged.canonicalUrl,
      sitemapPriority: input.sitemapPriority ?? 0.8,
      changeFrequency: input.changeFrequency ?? ChangeFrequency.WEEKLY,
      schemaType: merged.schemaType,
      ogTitle: input.ogTitle ?? null,
      ogDescription: input.ogDescription ?? null,
      ogImageUrl: input.ogImageUrl ?? null,
      template: input.template ?? 'service-location',
      headerStyle: input.headerStyle ?? 'default',
      footerStyle: input.footerStyle ?? 'default',
      showBreadcrumb: input.showBreadcrumb ?? true,
      customCss: input.customCss ?? null,
      visibility: input.visibility ?? PageVisibility.PUBLIC,
      publishAt: input.publishAt ?? null,
      publishedAt: input.status === PageStatus.PUBLISHED ? new Date() : null,
      createdById: userId ?? null,
      updatedById: userId ?? null,
      seoScore: derived.seoScore,
      seoIssues: derived.seoIssues,
      schemaJson: derived.schemaJson,
      robots: derived.robots,
      includeInSitemap: derived.includeInSitemap,
      robotsIntent: derived.robotsIntent,
      sitemapIntent: derived.sitemapIntent,
    },
  });

  if (input.relatedPageIds?.length) await writeLinks(created.id, input.relatedPageIds);

  logger.info(`[website] Page created: ${created.slug} (score ${created.seoScore})`);
  return {
    page: {
      ...serialisePage(created),
      locations: await areasOf(created.id),
      locationIds: derived.locationIds,
      relatedPageIds: await linkIdsOf(created.id),
    },
    report: derived.report,
  };
}

export async function updatePage(id: string, input: PageWriteInput, userId?: string) {
  input = stabilizeSignedMedia(input, config.MEDIA_CDN_BASE_URL, config.S3_PUBLIC_BASE_URL);
  const existing = await prisma.customPage.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError('Page not found.');

  const settings = await getSeoSettings();

  // A snapshot before every edit, so any change can be undone.
  await prisma.pageRevision.create({
    data: {
      pageId: id,
      label: `Before edit ${new Date().toISOString()}`,
      snapshot: existing as unknown as Prisma.InputJsonValue,
      createdById: userId ?? null,
    },
  });

  // A saved slug only ever changes when the admin names a different, usable one.
  // Absent, blank or nothing-but-punctuation all mean "keep it".
  let slug = existing.slug;
  const wantedSlug = slugify(input.slug ?? '');
  if (wantedSlug && wantedSlug !== existing.slug) {
    slug = await ensureUniqueSlug(wantedSlug, id);

    // The old URL keeps whatever authority it had earned. Without this the
    // change is a silent 404 and the ranking goes with it.
    if (existing.status === PageStatus.PUBLISHED) {
      await prisma.pageRedirect.upsert({
        where: { fromPath: existing.slug },
        create: { fromPath: existing.slug, toPath: slug, pageId: id, statusCode: 301 },
        update: { toPath: slug, pageId: id },
      });
      // Anything that already pointed at the old slug has to follow it, or the
      // chain ends at a 404 one hop later.
      await prisma.pageRedirect.updateMany({
        where: { toPath: existing.slug },
        data: { toPath: slug },
      });
      logger.info(`[website] 301 ${existing.slug} -> ${slug}`);
    }
    // Moving back to a slug this page used before: the page now answers there,
    // so a redirect from it could only ever point at itself.
    await prisma.pageRedirect.deleteMany({ where: { fromPath: slug } });
  }

  // A canonical still pointing at the old URL would tell crawlers to prefer the
  // address that now redirects. One set by hand to elsewhere is left alone.
  const siteBase = settings.siteUrl.replace(/\/$/, '');
  if (
    slug !== existing.slug &&
    (input.canonicalUrl ?? existing.canonicalUrl) === `${siteBase}/${existing.slug}`
  ) {
    input = { ...input, canonicalUrl: `${siteBase}/${slug}` };
  }

  // The stored areas are what the page currently covers; the input replaces
  // them wholesale when it names any, and is silent otherwise.
  const existingAreaIds = (
    await prisma.customPageLocation.findMany({
      where: { pageId: id },
      select: { locationId: true },
      orderBy: { sortOrder: 'asc' },
    })
  ).map((r) => r.locationId);

  const merged = {
    ...existing,
    ...input,
    locationIds:
      input.locationIds ??
      (input.locationId !== undefined
        ? input.locationId
          ? [input.locationId]
          : []
        : existingAreaIds.length
          ? existingAreaIds
          : existing.locationId
            ? [existing.locationId]
            : []),
    slug,
    blocks: input.blocks ?? asArray<PageBlock>(existing.blocks),
    highlights: input.highlights ?? asArray<string>(existing.highlights),
    benefits: input.benefits ?? asArray<string>(existing.benefits),
    faqs: input.faqs ?? asArray<{ question: string; answer: string }>(existing.faqs),
    h2Titles: input.h2Titles ?? asArray<string>(existing.h2Titles),
    secondaryKeywords: input.secondaryKeywords ?? asArray<string>(existing.secondaryKeywords),
    galleryImages: input.galleryImages ?? asArray<{ url: string; alt?: string }>(existing.galleryImages),
  };

  const derived = await derive(merged, settings, id, {
    robots: input.robots ?? existing.robotsIntent,
    includeInSitemap: input.includeInSitemap ?? existing.sitemapIntent,
  });

  const data: Prisma.CustomPageUpdateInput = {
    slug,
    updatedById: userId ?? null,
    locations: {
      deleteMany: {},
      create: derived.locationIds.map((locationId, sortOrder) => ({ locationId, sortOrder })),
    },
    seoScore: derived.seoScore,
    seoIssues: derived.seoIssues,
    schemaJson: derived.schemaJson,
    robots: derived.robots,
    includeInSitemap: derived.includeInSitemap,
    robotsIntent: derived.robotsIntent,
    sitemapIntent: derived.sitemapIntent,
  };

  const scalarKeys = [
    'type', 'title', 'shortDescription', 'mainDescription', 'featuredImageUrl',
    'featuredImageAlt', 'thumbnailUrl', 'relatedHeading', 'relatedAutoFill', 'videoUrl', 'priceNote', 'ctaText', 'ctaLink', 'showWhatsApp',
    'seoTitle', 'metaDescription', 'focusKeyword', 'canonicalUrl', 'sitemapPriority',
    'changeFrequency', 'schemaType', 'ogTitle', 'ogDescription', 'ogImageUrl',
    'template', 'headerStyle', 'footerStyle', 'showBreadcrumb', 'customCss',
    'visibility', 'status', 'publishAt', 'priceAmount',
  ] as const;
  for (const key of scalarKeys) {
    const value = (input as Record<string, unknown>)[key];
    if (value !== undefined) (data as Record<string, unknown>)[key] = value;
  }

  if (input.serviceId !== undefined) {
    data.service = input.serviceId ? { connect: { id: input.serviceId } } : { disconnect: true };
  }
  const primaryAreaId = derived.locationIds[0] ?? null;
  if (primaryAreaId !== existing.locationId) {
    data.location = primaryAreaId ? { connect: { id: primaryAreaId } } : { disconnect: true };
  }

  const jsonKeys = [
    'blocks', 'highlights', 'benefits', 'whatsIncluded', 'faqs', 'galleryImages', 'sections',
    'secondaryKeywords', 'h2Titles', 'h3Titles',
  ] as const;
  for (const key of jsonKeys) {
    const value = (input as Record<string, unknown>)[key];
    if (value !== undefined) {
      (data as Record<string, unknown>)[key] = value as unknown as Prisma.InputJsonValue;
    }
  }

  if (input.status === PageStatus.PUBLISHED && existing.status !== PageStatus.PUBLISHED) {
    data.publishedAt = new Date();
  }

  const updated = await prisma.customPage.update({ where: { id }, data });
  // Only when the caller sent a list: silence leaves the chosen links alone,
  // and an empty list clears them.
  if (input.relatedPageIds !== undefined) await writeLinks(id, input.relatedPageIds ?? []);
  return {
    page: {
      ...serialisePage(updated),
      locations: await areasOf(id),
      locationIds: derived.locationIds,
      relatedPageIds: await linkIdsOf(id),
    },
    report: derived.report,
  };
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

export async function publishPage(id: string, userId?: string) {
  const page = await prisma.customPage.findUnique({ where: { id } });
  if (!page) throw new NotFoundError('Page not found.');
  if (!page.title?.trim()) throw new BadRequestError('A page needs a title before it can be published.');
  // Drafts may be saved half-finished; this is where the requirement applies.
  if (page.status !== PageStatus.PUBLISHED && page.type === PageType.SERVICE_LOCATION) {
    const areaCount = page.locationId
      ? 1
      : await prisma.customPageLocation.count({ where: { pageId: id } });
    if (!page.serviceId || areaCount === 0) {
      throw new BadRequestError('A service+location page needs a service and at least one location before it can be published.');
    }
  }

  return prisma.customPage.update({
    where: { id },
    data: {
      status: PageStatus.PUBLISHED,
      publishedAt: page.publishedAt ?? new Date(),
      publishAt: null,
      trashedAt: null,
      updatedById: userId ?? null,
    },
  });
}

export async function schedulePage(id: string, when: Date, userId?: string) {
  if (when.getTime() <= Date.now()) {
    throw new BadRequestError('A scheduled publish time has to be in the future.');
  }
  return prisma.customPage.update({
    where: { id },
    data: { status: PageStatus.SCHEDULED, publishAt: when, updatedById: userId ?? null },
  });
}

export async function unpublishPage(id: string, userId?: string) {
  return prisma.customPage.update({
    where: { id },
    data: { status: PageStatus.DRAFT, publishAt: null, updatedById: userId ?? null },
  });
}

/** Soft delete. The row stays so its URL can still be redirected. */
export async function trashPage(id: string, userId?: string) {
  return prisma.customPage.update({
    where: { id },
    data: { status: PageStatus.TRASHED, trashedAt: new Date(), updatedById: userId ?? null },
  });
}

export async function restorePage(id: string, userId?: string) {
  return prisma.customPage.update({
    where: { id },
    data: { status: PageStatus.DRAFT, trashedAt: null, updatedById: userId ?? null },
  });
}

/**
 * Permanent delete.
 *
 * Leaves a redirect to the homepage behind when the page had been published:
 * a URL that once ranked should land somewhere useful rather than on a 404.
 */
export async function purgePage(id: string) {
  const page = await prisma.customPage.findUnique({ where: { id } });
  if (!page) throw new NotFoundError('Page not found.');

  if (page.publishedAt) {
    await prisma.pageRedirect.upsert({
      where: { fromPath: page.slug },
      create: { fromPath: page.slug, toPath: '', statusCode: 301 },
      update: { toPath: '', pageId: null },
    });
  }

  await prisma.customPage.delete({ where: { id } });
  return { id };
}

export async function duplicatePage(id: string, userId?: string) {
  const source = await prisma.customPage.findUnique({ where: { id } });
  if (!source) throw new NotFoundError('Page not found.');

  const slug = await ensureUniqueSlug(`${source.slug}-copy`);
  const settings = await getSeoSettings();

  const created = await prisma.customPage.create({
    data: {
      type: source.type,
      // Always a draft: a copy has, by definition, duplicate content until
      // somebody edits it.
      status: PageStatus.DRAFT,
      title: `${source.title} (Copy)`,
      slug,
      serviceId: source.serviceId,
      locationId: source.locationId,
      shortDescription: source.shortDescription,
      mainDescription: source.mainDescription,
      blocks: source.blocks as Prisma.InputJsonValue,
      highlights: source.highlights as Prisma.InputJsonValue,
      benefits: source.benefits as Prisma.InputJsonValue,
      whatsIncluded: source.whatsIncluded as Prisma.InputJsonValue,
      faqs: source.faqs as Prisma.InputJsonValue,
      featuredImageUrl: source.featuredImageUrl,
      featuredImageAlt: source.featuredImageAlt,
      galleryImages: source.galleryImages as Prisma.InputJsonValue,
      videoUrl: source.videoUrl,
      priceAmount: source.priceAmount,
      priceNote: source.priceNote,
      ctaText: source.ctaText,
      ctaLink: source.ctaLink,
      showWhatsApp: source.showWhatsApp,
      sections: source.sections as Prisma.InputJsonValue,
      seoTitle: source.seoTitle,
      metaDescription: source.metaDescription,
      focusKeyword: source.focusKeyword,
      secondaryKeywords: source.secondaryKeywords as Prisma.InputJsonValue,
      h2Titles: source.h2Titles as Prisma.InputJsonValue,
      h3Titles: source.h3Titles as Prisma.InputJsonValue,
      canonicalUrl: `${settings.siteUrl.replace(/\/$/, '')}/${slug}`,
      sitemapPriority: source.sitemapPriority,
      changeFrequency: source.changeFrequency,
      schemaType: source.schemaType,
      ogTitle: source.ogTitle,
      ogDescription: source.ogDescription,
      ogImageUrl: source.ogImageUrl,
      template: source.template,
      headerStyle: source.headerStyle,
      footerStyle: source.footerStyle,
      showBreadcrumb: source.showBreadcrumb,
      customCss: source.customCss,
      visibility: source.visibility,
      createdById: userId ?? null,
      updatedById: userId ?? null,
      // Rescored below, against the page it was copied from. Held out of the
      // index until then; the intent carries over, so a rewrite promotes it.
      seoScore: 0,
      robots: RobotsDirective.NOINDEX_FOLLOW,
      includeInSitemap: false,
      robotsIntent: source.robotsIntent,
      sitemapIntent: source.sitemapIntent,
    },
  });

  const { page } = await updatePage(created.id, {}, userId);
  return page;
}

export type BulkAction =
  | 'PUBLISH'
  | 'UNPUBLISH'
  | 'TRASH'
  | 'RESTORE'
  | 'DELETE'
  | 'INDEX'
  | 'NOINDEX'
  | 'RESCORE';

export async function bulkAction(ids: string[], action: BulkAction, userId?: string) {
  const results: { id: string; ok: boolean; error?: string }[] = [];

  for (const id of ids) {
    try {
      switch (action) {
        case 'PUBLISH': await publishPage(id, userId); break;
        case 'UNPUBLISH': await unpublishPage(id, userId); break;
        case 'TRASH': await trashPage(id, userId); break;
        case 'RESTORE': await restorePage(id, userId); break;
        case 'DELETE': await purgePage(id); break;
        case 'INDEX':
          await updatePage(id, { robots: RobotsDirective.INDEX_FOLLOW, includeInSitemap: true }, userId);
          break;
        case 'NOINDEX':
          // Through updatePage, not a raw write: this is an admin decision, and
          // it has to land on the intent columns or the next rescore undoes it.
          await updatePage(
            id,
            { robots: RobotsDirective.NOINDEX_FOLLOW, includeInSitemap: false },
            userId,
          );
          break;
        case 'RESCORE': await updatePage(id, {}, userId); break;
      }
      results.push({ id, ok: true });
    } catch (error) {
      results.push({ id, ok: false, error: (error as Error).message });
    }
  }

  return { results, succeeded: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}

// ─── Revisions ───────────────────────────────────────────────────────────────

export async function listRevisions(pageId: string) {
  return prisma.pageRevision.findMany({
    where: { pageId },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: { id: true, label: true, createdAt: true, createdById: true },
  });
}

export async function restoreRevision(pageId: string, revisionId: string, userId?: string) {
  const revision = await prisma.pageRevision.findUnique({ where: { id: revisionId } });
  if (!revision || revision.pageId !== pageId) throw new NotFoundError('Revision not found.');

  const snapshot = revision.snapshot as Record<string, any>;
  const { page } = await updatePage(
    pageId,
    {
      title: snapshot.title,
      shortDescription: snapshot.shortDescription,
      mainDescription: snapshot.mainDescription,
      blocks: asArray<PageBlock>(snapshot.blocks),
      highlights: asArray<string>(snapshot.highlights),
      benefits: asArray<string>(snapshot.benefits),
      whatsIncluded: asArray<string>(snapshot.whatsIncluded),
      faqs: asArray<{ question: string; answer: string }>(snapshot.faqs),
      seoTitle: snapshot.seoTitle,
      metaDescription: snapshot.metaDescription,
      focusKeyword: snapshot.focusKeyword,
      secondaryKeywords: asArray<string>(snapshot.secondaryKeywords),
      h2Titles: asArray<string>(snapshot.h2Titles),
      h3Titles: asArray<string>(snapshot.h3Titles),
    },
    userId,
  );
  return page;
}

// ─── Scheduled publishing ────────────────────────────────────────────────────

let scheduleTimer: ReturnType<typeof setInterval> | null = null;
const SCHEDULE_TICK_MS = 60_000;

/// Set once the tables are known to be missing, so the tick stops rather than
/// reporting the same schema problem every minute for the life of the process.
let schemaMissing = false;

/**
 * True for the two Prisma errors that mean "the database has not caught up with
 * the schema" — a missing table (P2021) or a missing column (P2022).
 *
 * Worth singling out because it is not a transient fault: retrying cannot fix
 * it, and a migration is the only thing that will.
 */
function isSchemaOutOfDate(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  return code === 'P2021' || code === 'P2022';
}

/** Flips SCHEDULED pages live once their time arrives. */
export async function publishDuePages(): Promise<number> {
  if (schemaMissing) return 0;

  const due = await prisma.customPage.findMany({
    where: { status: PageStatus.SCHEDULED, publishAt: { lte: new Date() } },
    select: { id: true, slug: true },
    take: 100,
  });

  for (const page of due) {
    try {
      await publishPage(page.id);
      logger.info(`[website] Scheduled page published: ${page.slug}`);
    } catch (error) {
      logger.error(`[website] Could not publish ${page.slug}: ${(error as Error).message}`);
    }
  }
  return due.length;
}

export function startScheduler(): void {
  if (scheduleTimer) return;
  scheduleTimer = setInterval(() => {
    publishDuePages().catch((error) => {
      // A database that has not had the website migration applied is a
      // deployment step that has not happened yet, not a fault to retry. Say so
      // once, clearly, and stand down — otherwise this fills the log with the
      // same stack trace every minute and buries everything else.
      if (isSchemaOutOfDate(error)) {
        schemaMissing = true;
        stopScheduler();
        logger.warn(
          '[website] Publish scheduler stopped: the website tables are not in ' +
            'this database yet. Apply the 20260907120000_add_website_management ' +
            'migration and restart to enable scheduled publishing.',
        );
        return;
      }
      logger.error(`[website] Scheduler tick failed: ${(error as Error).message}`);
    });
  }, SCHEDULE_TICK_MS);
  logger.info('[website] Publish scheduler started (every 60s).');
}

export function stopScheduler(): void {
  if (!scheduleTimer) return;
  clearInterval(scheduleTimer);
  scheduleTimer = null;
}

// ─── Public reads ────────────────────────────────────────────────────────────

/**
 * The page the public site renders, or the redirect that replaced it.
 *
 * Returns `{ redirectTo }` rather than throwing so the Next.js route can issue
 * a real 301 — the whole point of keeping the redirect table.
 */
export async function getPublicPage(
  slug: string,
): Promise<{ page: PublicPagePayload } | { redirectTo: string; statusCode: number }> {
  const normalised = slugify(slug);

  const page = await prisma.customPage.findFirst({
    where: { slug: normalised, status: PageStatus.PUBLISHED, visibility: PageVisibility.PUBLIC },
    include: {
      service: { select: { id: true, name: true, description: true } },
      location: { select: { id: true, name: true, city: true, state: true, pincode: true } },
      locations: {
        orderBy: { sortOrder: 'asc' },
        select: { location: { select: { id: true, name: true, city: true, state: true, pincode: true } } },
      },
    },
  });

  if (!page) {
    const redirect = await prisma.pageRedirect.findUnique({ where: { fromPath: normalised } });
    if (redirect) {
      await prisma.pageRedirect
        .update({ where: { id: redirect.id }, data: { hits: { increment: 1 } } })
        .catch(() => undefined);
      return { redirectTo: `/${redirect.toPath}`, statusCode: redirect.statusCode };
    }
    throw new NotFoundError('Page not found.');
  }

  const [settings, relatedPages, realReviews] = await Promise.all([
    getSeoSettings(),
    // Resolved here rather than fetched by the browser: a related-links strip
    // that appears after hydration is invisible to the crawler it exists for.
    getRelatedPages(page.id).catch(() => [] as RelatedPage[]),
    realReviewsFor(page.serviceId).catch(() => ({ average: null, count: 0, items: [] })),
  ]);
  const base = settings.siteUrl.replace(/\/$/, '');
  const resolvedSections = resolvePageSections(settings.pageDefaults, page.sections);

  return {
    page: {
      slug: page.slug,
      type: page.type,
      title: page.title,
      seoTitle: page.seoTitle || page.title,
      metaDescription: page.metaDescription || '',
      canonicalUrl: page.canonicalUrl || `${base}/${page.slug}`,
      robots: page.robots,
      ogTitle: page.ogTitle || page.seoTitle || page.title,
      ogDescription: page.ogDescription || page.metaDescription || '',
      ogImageUrl: page.ogImageUrl || page.featuredImageUrl || settings.defaultOgImageUrl,
      // Older rows froze signed S3 links into their JSON-LD; serve the stable CDN URL instead.
      schemaJson: stabilizeSignedMedia(page.schemaJson, config.MEDIA_CDN_BASE_URL, config.S3_PUBLIC_BASE_URL),
      blocks: asArray<PageBlock>(page.blocks),
      shortDescription: page.shortDescription,
      mainDescription: page.mainDescription,
      highlights: asArray<string>(page.highlights),
      benefits: asArray<string>(page.benefits),
      whatsIncluded: asArray<string>(page.whatsIncluded),
      // A half-written row saved in a draft is not something to show a reader.
      faqs: asArray<{ question: string; answer: string }>(page.faqs).filter(
        (f) => f?.question?.trim() && f?.answer?.trim(),
      ),
      featuredImageUrl: page.featuredImageUrl,
      featuredImageAlt: page.featuredImageAlt,
      thumbnailUrl: page.thumbnailUrl,
      galleryImages: asArray<{ url: string; alt?: string }>(page.galleryImages),
      videoUrl: page.videoUrl,
      priceAmount: page.priceAmount ? Number(page.priceAmount) : null,
      priceNote: page.priceNote,
      ctaText: page.ctaText,
      ctaLink: page.ctaLink,
      showWhatsApp: page.showWhatsApp,
      // Site defaults with this page's own text laid over them, resolved here
      // so the renderer never has to know which is which.
      sections: resolvedSections,
      contact: {
        phone: resolvedSections.contact?.phone || settings.contactPhone || null,
        whatsapp: resolvedSections.contact?.whatsapp || settings.whatsappNumber || null,
      },
      realReviews,
      template: page.template,
      headerStyle: page.headerStyle,
      footerStyle: page.footerStyle,
      showBreadcrumb: page.showBreadcrumb,
      customCss: page.customCss,
      breadcrumb: buildBreadcrumb({
        ...page,
        serviceHubSlug: await findServiceHubSlug(page.serviceId, page.id),
      }),
      service: page.service,
      location: page.location
        ? {
            id: page.location.id,
            name: page.location.name,
            city: page.location.city,
            state: page.location.state,
          }
        : null,
      // Primary first. The renderer uses this for the "areas we cover" list;
      // `location` above stays the one the address and breadcrumb are built on.
      locations: page.locations.map((l) => ({
        id: l.location.id,
        name: l.location.name,
        city: l.location.city,
        state: l.location.state,
      })),
      relatedPages,
      relatedHeading: page.relatedHeading,
      publishedAt: page.publishedAt?.toISOString() ?? null,
      updatedAt: page.updatedAt.toISOString(),
    },
  };
}

/** Resolve a published public page by its stable ID, independent of slug changes. */
export async function getPublicPageById(id: string) {
  const page = await prisma.customPage.findFirst({
    where: { id, status: PageStatus.PUBLISHED, visibility: PageVisibility.PUBLIC },
    select: { slug: true },
  });
  if (!page) throw new NotFoundError('Page not found.');
  return getPublicPage(page.slug);
}

/**
 * Everything that belongs in sitemap.xml.
 *
 * `includeInSitemap` is already false for anything the scorer rejected, so a
 * thin or duplicate page is never advertised to a crawler.
 */
export async function getSitemapEntries(): Promise<SitemapEntry[]> {
  const settings = await getSeoSettings();
  const base = settings.siteUrl.replace(/\/$/, '');

  const pages = await prisma.customPage.findMany({
    where: {
      status: PageStatus.PUBLISHED,
      visibility: PageVisibility.PUBLIC,
      includeInSitemap: true,
      robots: { in: [RobotsDirective.INDEX_FOLLOW, RobotsDirective.INDEX_NOFOLLOW] },
    },
    select: {
      slug: true,
      updatedAt: true,
      publishedAt: true,
      sitemapPriority: true,
      changeFrequency: true,
    },
    orderBy: { sitemapPriority: 'desc' },
  });

  return pages.map((p) => ({
    loc: `${base}/${p.slug}`,
    lastmod: (p.updatedAt ?? p.publishedAt ?? new Date()).toISOString(),
    changefreq: CHANGE_FREQUENCY_LABEL[p.changeFrequency],
    priority: p.sitemapPriority,
  }));
}


/**
 * What the sitemap contains, and what it leaves out.
 *
 * The second half is the point. `getSitemapEntries` answers "what will Google
 * be told about"; an admin staring at a page that will not rank needs the other
 * question answered — which published pages are missing from that list, and
 * which check is keeping each one out. Deriving the reason here means the
 * screen cannot drift away from the rule that actually applies.
 */
export async function getSitemapOverview() {
  const settings = await getSeoSettings();
  const base = settings.siteUrl.replace(/\/$/, '');

  const [entries, published, draftCount] = await Promise.all([
    getSitemapEntries(),
    prisma.customPage.findMany({
      where: { status: PageStatus.PUBLISHED },
      select: {
        id: true,
        title: true,
        slug: true,
        seoScore: true,
        seoIssues: true,
        robots: true,
        robotsIntent: true,
        includeInSitemap: true,
        sitemapIntent: true,
        visibility: true,
        updatedAt: true,
      },
      orderBy: { updatedAt: 'desc' },
    }),
    prisma.customPage.count({
      where: { status: { in: [PageStatus.DRAFT, PageStatus.PENDING_REVIEW, PageStatus.SCHEDULED] } },
    }),
  ]);

  const listed = new Set(entries.map((e) => e.loc));

  const excluded = published
    .filter((p) => !listed.has(`${base}/${p.slug}`))
    .map((p) => ({
      id: p.id,
      title: p.title,
      slug: p.slug,
      seoScore: p.seoScore,
      updatedAt: p.updatedAt.toISOString(),
      reason: exclusionReason(p, settings.minIndexableScore),
    }));

  return {
    siteUrl: base,
    sitemapUrl: `${base}/sitemap.xml`,
    robotsUrl: `${base}/robots.txt`,
    minIndexableScore: settings.minIndexableScore,
    counts: {
      listed: entries.length,
      excluded: excluded.length,
      unpublished: draftCount,
    },
    entries,
    excluded,
  };
}

/// Why one published page is missing from the sitemap, in the order the rules
/// are actually applied.
function exclusionReason(
  page: {
    seoIssues: Prisma.JsonValue;
    robots: RobotsDirective;
    robotsIntent: RobotsDirective;
    includeInSitemap: boolean;
    sitemapIntent: boolean;
    visibility: PageVisibility;
    seoScore: number;
  },
  minScore: number,
): { code: string; label: string; detail: string } {
  if (page.visibility !== PageVisibility.PUBLIC) {
    return {
      code: 'PRIVATE',
      label: 'Not public',
      detail: 'Visibility is set to private, so the page is admin-only.',
    };
  }

  const blocking = asArray<{ id: string; label: string; detail: string; state: string; blocksIndexing?: boolean }>(
    page.seoIssues,
  ).filter((c) => c.blocksIndexing && c.state === 'FAIL');

  if (blocking.length > 0) {
    return {
      code: 'BLOCKED',
      label: blocking[0].label,
      detail: blocking[0].detail,
    };
  }

  // An admin's own no-index is not the same as a page that fell short, and
  // telling someone their 92-point page "scores too low" sends them to rewrite
  // copy that was never the problem. The intent column is what separates them.
  if (page.robotsIntent.startsWith('NOINDEX')) {
    return {
      code: 'NOINDEX',
      label: 'Set to no-index',
      detail: 'The robots directive on the SEO step asks search engines to skip this page.',
    };
  }

  if (!page.sitemapIntent) {
    return {
      code: 'EXCLUDED',
      label: 'Excluded from the sitemap',
      detail: 'Include in Sitemap is switched off under Page Details.',
    };
  }

  if (page.seoScore < minScore) {
    return {
      code: 'SCORE',
      label: 'Below the score threshold',
      detail: `Scores ${page.seoScore} against the ${minScore} this site requires. Nothing is failing outright, so clearing warnings on the checklist will lift it.`,
    };
  }

  return {
    code: 'UNKNOWN',
    label: 'Held back',
    detail: `Scores ${page.seoScore} and passes every check, but is still marked ${page.robots.toLowerCase().replace('_', ', ')}. Re-save the page to rescore it.`,
  };
}

/**
 * Other published pages worth linking to from this one.
 *
 * Internal links are one of the few ranking signals entirely within a site's
 * own control, and a set of service and location pages that never link to each
 * other leaves all of it on the table. Relevance is ordered deliberately:
 * pages sharing this page's service come first, then pages covering the same
 * areas, then anything else recent. Sharing a service is the stronger signal,
 * because "the same thing somewhere else" is what a reader on a service page is
 * most likely to want.
 *
 * Only indexable pages are offered. Linking to a page search engines are being
 * told to ignore spends this page's link equity on a dead end.
 */
export async function getRelatedPages(pageId: string, limit = 6): Promise<RelatedPage[]> {
  const page = await prisma.customPage.findUnique({
    where: { id: pageId },
    select: {
      id: true,
      serviceId: true,
      relatedAutoFill: true,
      locations: { select: { locationId: true } },
      linksOut: { select: { toPageId: true }, orderBy: { sortOrder: 'asc' } },
    },
  });
  if (!page) return [];

  const areaIds = page.locations.map((l) => l.locationId);
  const chosenIds = page.linksOut.map((l) => l.toPageId);

  const base: Prisma.CustomPageWhereInput = {
    id: { not: pageId },
    status: PageStatus.PUBLISHED,
    visibility: PageVisibility.PUBLIC,
    robots: { in: [RobotsDirective.INDEX_FOLLOW, RobotsDirective.INDEX_NOFOLLOW] },
  };

  const select = {
    id: true,
    title: true,
    slug: true,
    shortDescription: true,
    metaDescription: true,
    thumbnailUrl: true,
    featuredImageUrl: true,
    type: true,
    service: { select: { name: true } },
    location: { select: { name: true, city: true } },
  } satisfies Prisma.CustomPageSelect;

  // Three passes rather than one query with an OR, because the order of the
  // buckets is the whole point and a single query cannot express it.
  const tiers: Prisma.CustomPageWhereInput[] = [];
  if (page.serviceId) tiers.push({ ...base, serviceId: page.serviceId });
  if (areaIds.length) {
    tiers.push({ ...base, locations: { some: { locationId: { in: areaIds } } } });
  }
  tiers.push(base);

  const picked = new Map<string, Awaited<ReturnType<typeof pick>>[number]>();

  async function pick(where: Prisma.CustomPageWhereInput) {
    return prisma.customPage.findMany({
      where,
      select,
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });
  }

  // An admin's own choices come first, in the order they set, and are not
  // subject to the indexability filter the suggestions use. Choosing a page by
  // hand is a decision about what a reader should see next; second-guessing it
  // would make the picker look broken. They do still have to be published and
  // public, because anything else is a link to a 404 or a private page.
  if (chosenIds.length) {
    const chosen = await prisma.customPage.findMany({
      where: {
        id: { in: chosenIds, not: pageId },
        status: PageStatus.PUBLISHED,
        visibility: PageVisibility.PUBLIC,
      },
      select,
    });
    const byId = new Map(chosen.map((c) => [c.id, c]));
    for (const id of chosenIds) {
      const row = byId.get(id);
      if (row && picked.size < limit) picked.set(row.id, row);
    }
  }

  // Suggestions only fill whatever room is left, and only when the admin has
  // not turned that off.
  if (chosenIds.length === 0 || page.relatedAutoFill) {
    for (const where of tiers) {
      if (picked.size >= limit) break;
      for (const row of await pick(where)) {
        if (picked.size >= limit) break;
        if (!picked.has(row.id)) picked.set(row.id, row);
      }
    }
  }

  return [...picked.values()].map((p) => ({
    id: p.id,
    title: p.title,
    slug: p.slug,
    type: p.type,
    excerpt: (p.shortDescription || p.metaDescription || '').slice(0, 160),
    // Kept separate rather than merged into one field, so the card can fall
    // back to the featured photo when the thumbnail file fails to load, not
    // only when no thumbnail was set.
    thumbnailUrl: mediaUrl(p.thumbnailUrl) ?? null,
    featuredImageUrl: mediaUrl(p.featuredImageUrl) ?? null,
    serviceName: p.service?.name ?? null,
    areaName: p.location ? `${p.location.name}, ${p.location.city}` : null,
  }));
}

/**
 * Pages an admin can choose to link to, for the picker in the editor.
 *
 * Every page is returned whatever its status, flagged with whether it will
 * actually appear. Hiding drafts would make a page that is about to be
 * published impossible to link to ahead of time; showing them unflagged would
 * let an admin build a strip that renders empty.
 */
export async function getLinkOptions(params: {
  search?: string;
  excludeId?: string;
  limit?: number;
  /// Resolve exactly these pages, for showing a saved selection by name.
  ids?: string[];
}) {
  const limit = Math.min(50, Math.max(1, params.limit ?? 30));
  const search = params.search?.trim();
  const ids = params.ids?.filter(Boolean) ?? [];

  const rows = await prisma.customPage.findMany({
    where: {
      status: { not: PageStatus.TRASHED },
      ...(ids.length ? { id: { in: ids } } : params.excludeId ? { id: { not: params.excludeId } } : {}),
      ...(search
        ? {
            OR: [
              { title: { contains: search, mode: 'insensitive' } },
              { slug: { contains: search, mode: 'insensitive' } },
              { service: { name: { contains: search, mode: 'insensitive' } } },
              { location: { name: { contains: search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    },
    select: {
      id: true,
      title: true,
      slug: true,
      type: true,
      status: true,
      visibility: true,
      robots: true,
      thumbnailUrl: true,
      featuredImageUrl: true,
      service: { select: { name: true } },
      location: { select: { name: true } },
    },
    orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
    take: ids.length ? ids.length : limit,
  });

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    slug: r.slug,
    type: r.type,
    status: r.status,
    // What an admin needs to know before choosing it: will it show at all.
    willShow: r.status === PageStatus.PUBLISHED && r.visibility === PageVisibility.PUBLIC,
    indexable: r.robots === RobotsDirective.INDEX_FOLLOW || r.robots === RobotsDirective.INDEX_NOFOLLOW,
    thumbnailUrl: mediaUrl(r.thumbnailUrl) ?? mediaUrl(r.featuredImageUrl) ?? null,
    ownThumbnailUrl: mediaUrl(r.thumbnailUrl) ?? null,
    featuredImageUrl: mediaUrl(r.featuredImageUrl) ?? null,
    serviceName: r.service?.name ?? null,
    areaName: r.location?.name ?? null,
  }));
}

/// Replaces the chosen links of one page, in the order given.
async function writeLinks(pageId: string, ids: string[]) {
  const unique = [...new Set(ids.filter((id) => id && id !== pageId))].slice(0, 24);
  await prisma.$transaction([
    prisma.customPageLink.deleteMany({ where: { fromPageId: pageId } }),
    ...(unique.length
      ? [
          prisma.customPageLink.createMany({
            data: unique.map((toPageId, sortOrder) => ({ fromPageId: pageId, toPageId, sortOrder })),
            skipDuplicates: true,
          }),
        ]
      : []),
  ]);
}

/// The chosen link ids of one page, in order.
async function linkIdsOf(pageId: string) {
  const rows = await prisma.customPageLink.findMany({
    where: { fromPageId: pageId },
    select: { toPageId: true },
    orderBy: { sortOrder: 'asc' },
  });
  return rows.map((r) => r.toPageId);
}

export async function getRobotsTxt(): Promise<string> {
  const settings = await getSeoSettings();
  if (settings.robotsTxt?.trim()) return settings.robotsTxt;

  const base = settings.siteUrl.replace(/\/$/, '');
  return [
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /api/',
    '',
    `Sitemap: ${base}/sitemap.xml`,
  ].join('\n');
}

export async function listRedirects() {
  return prisma.pageRedirect.findMany({ orderBy: { createdAt: 'desc' }, take: 500 });
}

// ─── Analytics ───────────────────────────────────────────────────────────────

/** Records one page view. Upserts the day's row rather than storing an event. */
/**
 * Counts one visit against today's row for a page.
 *
 * A single statement, and it has to be. Views arrive concurrently and the
 * controller answers before this runs, so several of these are always in flight
 * at once. Reading the current counts into JavaScript, adding one and writing
 * the object back loses every increment but the last: four simultaneous visits
 * from four sources used to leave exactly one source recorded. Postgres does
 * the read and the add inside the same statement instead, so nothing is lost
 * however many arrive together.
 */
export async function recordView(
  slug: string,
  meta: { unique?: boolean; source?: string; device?: string; ip?: string } = {},
) {
  const page = await prisma.customPage.findUnique({ where: { slug: slugify(slug) }, select: { id: true } });
  if (!page) return;
  // One view per visitor per day: refreshing, a private window or a second
  // browser on the same connection does not count again.
  if (!(await isFirstViewToday(`page:${page.id}`, meta.ip))) return;

  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  const day = date.toISOString().slice(0, 10);

  // Every view that gets this far is a new visitor for the day.
  const unique = 1;
  // Keys land in a JSON document and are read back as labels, so they are
  // constrained here rather than trusted from the request body.
  const source = cleanKey(meta.source);
  const device = cleanKey(meta.device);

  await prisma.$executeRaw`
    INSERT INTO "page_daily_stats" ("id", "pageId", "date", "views", "uniqueVisitors", "sources", "devices")
    VALUES (
      gen_random_uuid(),
      ${page.id},
      ${day}::date,
      1,
      ${unique},
      CASE WHEN ${source}::text IS NULL THEN '{}'::jsonb
           ELSE jsonb_build_object(${source}::text, 1) END,
      CASE WHEN ${device}::text IS NULL THEN '{}'::jsonb
           ELSE jsonb_build_object(${device}::text, 1) END
    )
    ON CONFLICT ("pageId", "date") DO UPDATE SET
      "views" = "page_daily_stats"."views" + 1,
      "uniqueVisitors" = "page_daily_stats"."uniqueVisitors" + ${unique},
      "sources" = CASE WHEN ${source}::text IS NULL THEN "page_daily_stats"."sources"
        ELSE jsonb_set(
          COALESCE("page_daily_stats"."sources", '{}'::jsonb),
          ARRAY[${source}::text],
          to_jsonb(COALESCE(("page_daily_stats"."sources" ->> ${source}::text)::int, 0) + 1)
        ) END,
      "devices" = CASE WHEN ${device}::text IS NULL THEN "page_daily_stats"."devices"
        ELSE jsonb_set(
          COALESCE("page_daily_stats"."devices", '{}'::jsonb),
          ARRAY[${device}::text],
          to_jsonb(COALESCE(("page_daily_stats"."devices" ->> ${device}::text)::int, 0) + 1)
        ) END
  `;
}

/// A short lowercase label, or null. Anything else is not a bucket worth having.
function cleanKey(value?: string): string | null {
  const key = value?.trim().toLowerCase();
  if (!key) return null;
  return /^[a-z0-9_-]{1,40}$/.test(key) ? key : 'other';
}

export async function getPageAnalytics(pageId: string, from?: Date, to?: Date) {
  const end = to ?? new Date();
  const start = from ?? new Date(end.getTime() - 29 * 24 * 60 * 60 * 1000);
  start.setUTCHours(0, 0, 0, 0);

  const [page, rows] = await Promise.all([
    prisma.customPage.findUnique({
      where: { id: pageId },
      select: {
        id: true,
        title: true,
        slug: true,
        status: true,
        seoScore: true,
        robots: true,
        includeInSitemap: true,
        publishedAt: true,
      },
    }),
    prisma.pageDailyStat.findMany({
      where: { pageId, date: { gte: start, lte: end } },
      orderBy: { date: 'asc' },
    }),
  ]);
  if (!page) throw new NotFoundError('Page not found.');

  const totals = rows.reduce(
    (acc, r) => ({
      views: acc.views + r.views,
      uniqueVisitors: acc.uniqueVisitors + r.uniqueVisitors,
      clicks: acc.clicks + r.clicks,
      conversions: acc.conversions + r.conversions,
    }),
    { views: 0, uniqueVisitors: 0, clicks: 0, conversions: 0 },
  );

  const sources: Record<string, number> = {};
  const devices: Record<string, number> = {};
  for (const row of rows) {
    for (const [k, v] of Object.entries((row.sources as Record<string, number>) ?? {})) {
      sources[k] = (sources[k] ?? 0) + Number(v);
    }
    for (const [k, v] of Object.entries((row.devices as Record<string, number>) ?? {})) {
      devices[k] = (devices[k] ?? 0) + Number(v);
    }
  }

  const withTime = rows.filter((r) => r.avgTimeSeconds > 0);
  const avgTimeSeconds = withTime.length
    ? Math.round(withTime.reduce((s, r) => s + r.avgTimeSeconds, 0) / withTime.length)
    : 0;
  const withBounce = rows.filter((r) => r.bounceRate > 0);
  const bounceRate = withBounce.length
    ? Number((withBounce.reduce((s, r) => s + r.bounceRate, 0) / withBounce.length).toFixed(1))
    : 0;

  return {
    // The screen needs to name the page it is showing, and an operator looking
    // at a flat line wants to know whether it is even indexable before
    // wondering why nobody visits. One request rather than two.
    page: {
      ...page,
      publishedAt: page.publishedAt?.toISOString() ?? null,
    },
    range: { from: start.toISOString(), to: end.toISOString() },
    totals: { ...totals, avgTimeSeconds, bounceRate },
    series: rows.map((r) => ({
      date: r.date.toISOString().slice(0, 10),
      views: r.views,
      uniqueVisitors: r.uniqueVisitors,
      clicks: r.clicks,
      conversions: r.conversions,
    })),
    sources,
    devices,
  };
}
