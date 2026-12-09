import { z } from 'zod';
import { ReviewStatus } from '@prisma/client';
import prisma from '../../utils/prisma';

/**
 * The editable content of a custom page's fixed sections.
 *
 * Every section a page renders — hero badges and trust strip, "About", "How It
 * Works", "Why Choose", care guidance, reviews, FAQ banners, pricing and the
 * call-to-action — reads its text from here instead of from strings in the
 * renderer. The same shape is stored twice:
 *
 *  - once site-wide (`SeoSetting.pageDefaults`), the default for every page;
 *  - once per page (`CustomPage.sections`), overriding the defaults field by
 *    field for that page only.
 *
 * A field left out means "use the default"; an empty list is a deliberate
 * "show none". Text may use {service}, {location} and {price}, filled in when
 * the page is rendered.
 */

const text = (max: number) => z.string().trim().max(max);
const icon = z.string().trim().max(40);

const badge = z.object({ icon: icon.optional(), label: text(80) });
const card = z.object({ icon: icon.optional(), title: text(120), description: text(400).optional() });
const stat = z.object({ icon: icon.optional(), value: text(40), label: text(80) });
const testimonial = z.object({
  author: text(80),
  location: text(80).optional(),
  rating: z.number().int().min(1).max(5).optional(),
  text: text(600),
  photoUrl: text(1000).optional(),
});
const faq = z.object({ question: text(300), answer: text(2000) });
/// A place shown in the "Serving All Across" card, picked from the map rather
/// than from the managed locations. The link is a site path or a full web
/// address, never anything a browser would run, such as javascript:.
const areaPlace = z
  .object({
    name: text(80).min(1),
    href: z
      .string()
      .trim()
      .max(500)
      .regex(/^(\/(?!\/)|https?:\/\/)/i, 'A link must start with / or https://')
      .or(z.literal(''))
      .optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  })
  .strict();

const section = <T extends z.ZodRawShape>(shape: T) =>
  z
    .object({ visible: z.boolean(), ...shape })
    .partial()
    .strict();

export const pageSectionsSchema = z
  .object({
    contact: z.object({ phone: text(20), whatsapp: text(20) }).partial().strict(),
    areas: section({ places: z.array(areaPlace).max(30) }),
    hero: section({
      badge: text(80),
      badges: z.array(badge).max(6),
      showRating: z.boolean(),
      ratingValue: text(10),
      ratingCountText: text(60),
      trustText: text(140),
      availabilityText: text(40),
      arrivalText: text(60),
      imageBadgeTopTitle: text(40),
      imageBadgeTopSubtitle: text(60),
      imageBadgeBottomTitle: text(40),
      imageBadgeBottomSubtitle: text(60),
      featureCards: z.array(card).max(8),
      showLocationCard: z.boolean(),
      trustStats: z.array(stat).max(6),
    }),
    about: section({ label: text(60), heading: text(160), subtitle: text(160), features: z.array(badge).max(8) }),
    inclusions: section({
      heading: text(120),
      subtitle: text(160),
      includedTitle: text(60),
      notIncludedTitle: text(60),
      included: z.array(text(300)).max(30),
      notIncluded: z.array(text(300)).max(30),
    }),
    howItWorks: section({ heading: text(120), subtitle: text(200), steps: z.array(card).max(8) }),
    care: section({
      heading: text(120),
      subtitle: text(160),
      benefitsTitle: text(60),
      benefits: z.array(text(300)).max(20),
      preparationTitle: text(60),
      preparation: z.array(text(300)).max(20),
      afterCareTitle: text(60),
      afterCare: z.array(text(300)).max(20),
      noticeTitle: text(80),
      noticeText: text(600),
    }),
    whyChoose: section({ heading: text(120), subtitle: text(160), items: z.array(card).max(8) }),
    reviews: section({
      heading: text(120),
      subtitle: text(160),
      showRealReviews: z.boolean(),
      ratingValue: text(10),
      ratingCountText: text(60),
      testimonials: z.array(testimonial).max(12),
    }),
    faq: section({
      heading: text(120),
      subtitle: text(200),
      items: z.array(faq).max(30),
      supportVisible: z.boolean(),
      supportTitle: text(80),
      supportText: text(200),
      safetyVisible: z.boolean(),
      safetyTitle: text(80),
      safetyText: text(600),
      disclaimerVisible: z.boolean(),
      disclaimerTitle: text(80),
      disclaimerText: text(600),
    }),
    pricing: section({ heading: text(120), label: text(60), coverText: text(300) }),
    cta: section({
      heading: text(160),
      body: text(400),
      statusText: text(80),
      highlights: z.array(badge).max(6),
      callText: text(40),
      whatsappText: text(40),
    }),
  })
  .partial()
  .strict();

export type PageSections = z.infer<typeof pageSectionsSchema>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/// The section keys a page or the site defaults can hold. Anything else stored
/// next to them in `SeoSetting.pageDefaults` (such as `footerLinks`) is not
/// section content.
export const SECTION_KEYS = Object.keys(pageSectionsSchema.shape) as (keyof PageSections)[];

/// A stored value that means "not set here": the next layer fills it in.
/// `''` is not one of them: that is the editor's deliberate "Hide".
const isUnset = (value: unknown) => value === undefined || value === null;

/// Stored JSON, read defensively, field by field: a value that no longer fits
/// the schema (or is null) is dropped on its own, so it falls back to the next
/// layer instead of taking the rest of its section with it. One bad field in a
/// Page Defaults section must not remove that section's rating, badges and
/// text from every live page.
export function readSections(value: unknown): PageSections {
  const parsed = pageSectionsSchema.safeParse(value ?? {});
  if (parsed.success) return withoutUnset(parsed.data);
  if (!isObject(value)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, section] of Object.entries(value)) {
    if (!(SECTION_KEYS as string[]).includes(key) || isUnset(section)) continue;
    const whole = pageSectionsSchema.safeParse({ [key]: section });
    if (whole.success) {
      Object.assign(out, withoutUnset(whole.data));
      continue;
    }
    if (!isObject(section)) continue;
    const kept: Record<string, unknown> = {};
    for (const [field, fieldValue] of Object.entries(section)) {
      if (isUnset(fieldValue)) continue;
      const one = pageSectionsSchema.safeParse({ [key]: { [field]: fieldValue } });
      if (one.success) Object.assign(kept, (one.data as Record<string, Record<string, unknown>>)[key]);
    }
    if (Object.keys(kept).length) out[key] = kept;
  }
  return out as PageSections;
}

function withoutUnset(sections: PageSections): PageSections {
  const out: Record<string, unknown> = {};
  for (const [key, section] of Object.entries(sections)) {
    if (isUnset(section)) continue;
    if (!isObject(section)) {
      out[key] = section;
      continue;
    }
    const kept = Object.fromEntries(Object.entries(section).filter(([, v]) => !isUnset(v)));
    if (Object.keys(kept).length) out[key] = kept;
  }
  return out as PageSections;
}

/**
 * Page overrides laid over the site defaults, one field at a time.
 *
 * Per field: the page's own value if it sets one, else the Page Defaults value,
 * else nothing (and the renderer leaves that part out). A field the page does
 * not mention, or holds as null, never hides a default.
 */
export function mergeSections(defaults: PageSections, page: PageSections): PageSections {
  const merged: Record<string, unknown> = { ...defaults };
  for (const [key, value] of Object.entries(page)) {
    if (isUnset(value)) continue;
    const base = merged[key];
    if (isObject(base) && isObject(value)) {
      const next: Record<string, unknown> = { ...base };
      for (const [field, fieldValue] of Object.entries(value)) if (!isUnset(fieldValue)) next[field] = fieldValue;
      merged[key] = next;
    } else {
      merged[key] = value;
    }
  }
  return merged as PageSections;
}

/// What a live page shows: its stored sections over the stored Page Defaults.
export function resolvePageSections(storedDefaults: unknown, storedPage: unknown): PageSections {
  return mergeSections(readSections(storedDefaults), readSections(storedPage));
}

/**
 * The new `SeoSetting.pageDefaults` after a Page Defaults save: the sections
 * sent replace the stored ones outright — so a section reset in the editor is
 * gone, not left behind on every page — while anything stored alongside that
 * is not a section (footer links) is kept.
 */
export function nextStoredDefaults(stored: unknown, sections: PageSections): Record<string, unknown> {
  const kept = isObject(stored)
    ? Object.fromEntries(Object.entries(stored).filter(([key]) => !(SECTION_KEYS as string[]).includes(key)))
    : {};
  return { ...kept, ...withoutUnset(sections) };
}

/**
 * Real, approved patient reviews for the page's service, with the average.
 *
 * Only these are shown as verified. Names are shortened to first name and
 * initial: a public page is no place for a patient's full name.
 */
export async function realReviewsFor(serviceId: string | null) {
  if (!serviceId) return { average: null, count: 0, items: [] };
  const where = { status: ReviewStatus.APPROVED, nursingRequest: { nursingServiceId: serviceId } };
  const [aggregate, rows] = await Promise.all([
    prisma.review.aggregate({ where, _avg: { rating: true }, _count: true }),
    prisma.review.findMany({
      where: { ...where, comment: { not: null } },
      orderBy: { createdAt: 'desc' },
      take: 6,
      select: { id: true, rating: true, comment: true, createdAt: true, patient: { select: { user: { select: { name: true } } } } },
    }),
  ]);

  const shortName = (name?: string | null) => {
    const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'Patient';
    return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
  };

  return {
    average: aggregate._avg.rating ? Number(aggregate._avg.rating.toFixed(1)) : null,
    count: aggregate._count,
    items: rows
      .filter((r) => r.comment?.trim())
      .map((r) => ({ id: r.id, author: shortName(r.patient?.user?.name), rating: r.rating, text: r.comment!.trim(), createdAt: r.createdAt.toISOString() })),
  };
}
