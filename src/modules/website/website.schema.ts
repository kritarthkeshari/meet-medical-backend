import { z } from 'zod';
import {
  ChangeFrequency,
  PageStatus,
  PageType,
  PageVisibility,
  RobotsDirective,
} from '@prisma/client';
import { PAGE_BLOCK_TYPES } from './website.types';
import { pageSectionsSchema } from './website.sections';

/**
 * What a client is allowed to send.
 *
 * Notably absent: `seoScore`, `seoIssues`, `schemaJson`, `publishedAt`. Those
 * are derived server-side on every write. A score the browser could set would
 * be a number that means nothing.
 */

const blockSchema = z.object({
  id: z.string().min(1),
  type: z.enum(PAGE_BLOCK_TYPES),
  enabled: z.boolean().default(true),
  props: z.record(z.unknown()).default({}),
});

// Either side may be empty: a draft has to save with a question still being
// written. Incomplete rows are left out of the public page, its schema and the
// score, so they cost nothing there.
const faqSchema = z.object({
  question: z.string().max(300),
  answer: z.string().max(3000),
});

const galleryImageSchema = z.object({
  url: z.string().min(1),
  alt: z.string().max(200).optional(),
});

/// Shared by create and update. Everything optional; the update route relies on
/// "undefined means leave it alone".
const pageBody = z.object({
  type: z.nativeEnum(PageType).optional(),
  status: z.nativeEnum(PageStatus).optional(),
  title: z.string().min(1, 'A page needs a title.').max(200).optional(),
  slug: z.string().max(160).optional(),
  serviceId: z.string().uuid().nullable().optional(),
  /// The primary area. Ignored when `locationIds` is present, which supersedes
  /// it; kept so anything written against the single-location API still works.
  locationId: z.string().uuid().nullable().optional(),
  /// Every area the page covers, primary first. Capped because the title, the
  /// slug and the areaServed graph all grow with it.
  locationIds: z.array(z.string().uuid()).max(25).optional(),

  shortDescription: z.string().max(500).nullable().optional(),
  mainDescription: z.string().max(20000).nullable().optional(),
  blocks: z.array(blockSchema).max(60).optional(),
  highlights: z.array(z.string().max(300)).max(30).optional(),
  benefits: z.array(z.string().max(300)).max(30).optional(),
  whatsIncluded: z.array(z.string().max(300)).max(30).optional(),
  faqs: z.array(faqSchema).max(50).optional(),

  featuredImageUrl: z.string().max(1000).nullable().optional(),
  featuredImageAlt: z.string().max(200).nullable().optional(),
  /// Either a full URL or a bare S3 key from the uploader, so no url() here.
  thumbnailUrl: z.string().max(1000).nullable().optional(),
  relatedPageIds: z.array(z.string().uuid()).max(24).optional(),
  relatedHeading: z.string().max(120).nullable().optional(),
  relatedAutoFill: z.boolean().optional(),
  galleryImages: z.array(galleryImageSchema).max(40).optional(),
  videoUrl: z.string().max(1000).nullable().optional(),

  // A Decimal read back from the API arrives as a string, and older clients
  // post it straight back. Empty means "no price" rather than free.
  priceAmount: z
    .preprocess(
      (v) => (v === '' ? null : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v),
      z.number().nonnegative().nullable(),
    )
    .optional(),
  priceNote: z.string().max(120).nullable().optional(),
  ctaText: z.string().max(60).nullable().optional(),
  /// A site path or a full web address. Never anything a browser would run,
  /// such as javascript:. Empty means the site's default booking action.
  ctaLink: z
    .string()
    .trim()
    .max(500)
    .regex(/^(\/(?!\/)|https?:\/\/\S)/i, 'The button link must start with / or https://')
    .or(z.literal(''))
    .nullable()
    .optional()
    .transform((v) => (v === '' ? null : v)),
  showWhatsApp: z.boolean().optional(),
  sections: pageSectionsSchema.optional(),

  // Length caps mirror what search results actually display, so the field
  // cannot hold something that will only ever be truncated.
  seoTitle: z.string().max(120).nullable().optional(),
  metaDescription: z.string().max(320).nullable().optional(),
  focusKeyword: z.string().max(120).nullable().optional(),
  secondaryKeywords: z.array(z.string().max(120)).max(20).optional(),
  h2Titles: z.array(z.string().max(200)).max(30).optional(),
  h3Titles: z.array(z.string().max(200)).max(40).optional(),
  canonicalUrl: z.string().max(1000).nullable().optional(),
  robots: z.nativeEnum(RobotsDirective).optional(),
  includeInSitemap: z.boolean().optional(),
  sitemapPriority: z.number().min(0).max(1).optional(),
  changeFrequency: z.nativeEnum(ChangeFrequency).optional(),
  schemaType: z.string().max(60).nullable().optional(),
  ogTitle: z.string().max(200).nullable().optional(),
  ogDescription: z.string().max(500).nullable().optional(),
  ogImageUrl: z.string().max(1000).nullable().optional(),

  template: z.string().max(60).optional(),
  headerStyle: z.string().max(60).optional(),
  footerStyle: z.string().max(60).optional(),
  showBreadcrumb: z.boolean().optional(),
  customCss: z.string().max(20000).nullable().optional(),
  visibility: z.nativeEnum(PageVisibility).optional(),
  publishAt: z.coerce.date().nullable().optional(),
});

export const createPageSchema = z.object({
  // Only a page going live needs its service and area. A draft is allowed to be
  // unfinished, and publishPage checks again before it is promoted.
  body: pageBody.refine(
    (b) =>
      (b.status ?? PageStatus.DRAFT) === PageStatus.DRAFT ||
      b.type !== PageType.SERVICE_LOCATION ||
      (!!b.serviceId && (!!b.locationId || (b.locationIds?.length ?? 0) > 0)),
    { message: 'A service+location page needs a service and at least one location.' },
  ),
});

export const updatePageSchema = z.object({
  body: pageBody,
  params: z.object({ id: z.string().uuid('Valid page id required') }),
});

export const pageIdSchema = z.object({
  params: z.object({ id: z.string().uuid('Valid page id required') }),
});

export const listPagesSchema = z.object({
  query: z.object({
    search: z.string().max(200).optional(),
    type: z.nativeEnum(PageType).optional(),
    status: z.nativeEnum(PageStatus).optional(),
    serviceId: z.string().uuid().optional(),
    locationId: z.string().uuid().optional(),
    bucket: z.enum(['ALL', 'NEEDS_SEO_FIX', 'INDEXED', 'NOT_INDEXED']).optional(),
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).optional(),
    sortBy: z.enum(['title', 'updatedAt', 'createdAt', 'seoScore', 'views']).optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  }),
});

export const slugCheckSchema = z.object({
  query: z.object({
    slug: z.string().min(1, 'Slug is required'),
    excludeId: z.string().uuid().optional(),
  }),
});

export const linkOptionsSchema = z.object({
  query: z.object({
    search: z.string().max(200).optional(),
    excludeId: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    ids: z.string().max(2000).optional(),
  }),
});

export const serviceContentSchema = z.object({
  params: z.object({ id: z.string().uuid('Valid service id required') }),
});

export const suggestSchema = z.object({
  query: z.object({
    type: z.nativeEnum(PageType).optional(),
    serviceId: z.string().uuid().optional(),
    locationId: z.string().uuid().optional(),
    pageId: z.string().uuid().optional(),
    // Express gives one string for ?locationIds=a,b and an array for
    // ?locationIds=a&locationIds=b. Both reach here, so both are accepted.
    locationIds: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .transform((v) =>
        v === undefined
          ? undefined
          : (Array.isArray(v) ? v : v.split(','))
              .map((id) => id.trim())
              .filter(Boolean),
      ),
  }),
});

/// The wizard's live SEO panel: score a draft that has not been saved.
export const previewScoreSchema = z.object({
  body: pageBody.extend({
    id: z.string().uuid().optional(),
    title: z.string().max(200).default(''),
    slug: z.string().max(160).default(''),
  }),
});

export const scheduleSchema = z.object({
  body: z.object({ publishAt: z.coerce.date() }),
  params: z.object({ id: z.string().uuid('Valid page id required') }),
});

export const bulkActionSchema = z.object({
  body: z.object({
    ids: z.array(z.string().uuid()).min(1, 'Select at least one page.').max(500),
    action: z.enum([
      'PUBLISH',
      'UNPUBLISH',
      'TRASH',
      'RESTORE',
      'DELETE',
      'INDEX',
      'NOINDEX',
      'RESCORE',
    ]),
  }),
});

export const restoreRevisionSchema = z.object({
  params: z.object({
    id: z.string().uuid('Valid page id required'),
    revisionId: z.string().uuid('Valid revision id required'),
  }),
});

export const analyticsSchema = z.object({
  params: z.object({ id: z.string().uuid('Valid page id required') }),
  query: z.object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  }),
});

export const seoSettingsSchema = z.object({
  body: z.object({
    siteName: z.string().max(120).optional(),
    siteUrl: z.string().url('Site URL must be a full URL').optional(),
    defaultTitleSuffix: z.string().max(60).nullable().optional(),
    defaultMetaDescription: z.string().max(320).nullable().optional(),
    defaultOgImageUrl: z.string().max(1000).nullable().optional(),
    robotsTxt: z.string().max(10000).nullable().optional(),
    googleVerification: z.string().max(200).nullable().optional(),
    bingVerification: z.string().max(200).nullable().optional(),
    gaMeasurementId: z.string().max(60).nullable().optional(),
    gscPropertyUrl: z.string().max(500).nullable().optional(),
    minIndexableScore: z.number().int().min(0).max(100).optional(),
    minIndexableWords: z.number().int().min(0).max(5000).optional(),
  }),
});

/// A phone number as a person would type it: digits, spaces, +, -, brackets.
const phone = z
  .string()
  .trim()
  .max(20)
  .regex(/^[+\d][\d\s()-]{5,19}$/, 'Enter a valid phone number, e.g. +91 98xxxxxx00')
  .nullable()
  .optional()
  .or(z.literal(''));

export const pageDefaultsSchema = z.object({
  body: z.object({
    contactPhone: phone,
    whatsappNumber: phone,
    pageDefaults: pageSectionsSchema.optional(),
  }),
});

export const footerLinksSchema = z.object({
  body: z.object({
    links: z.array(z.object({
      label: z.string().trim().min(1).max(80),
      href: z.string().trim().regex(/^\/(?!\/)[a-zA-Z0-9/_-]*$/, 'Use an internal site path'),
      group: z.enum(['SERVICES', 'COMPANY', 'SUPPORT']),
      enabled: z.boolean(),
      pageId: z.string().uuid().nullable().optional(),
      fullUrl: z.string().trim().url().regex(/^https?:\/\//).max(2048).nullable().optional(),
      useFullUrl: z.boolean().optional(),
    }).refine((link) => !link.useFullUrl || !!link.fullUrl, 'Provide the full URL before enabling it')).max(60),
  }),
});

export const recordViewSchema = z.object({
  body: z.object({
    slug: z.string().min(1),
    unique: z.boolean().optional(),
    source: z.string().max(40).optional(),
    device: z.string().max(20).optional(),
  }),
});
