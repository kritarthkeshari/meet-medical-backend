import { ChangeFrequency, PageStatus, PageType, RobotsDirective } from '@prisma/client';

/// One section of the content builder, in render order.
///
/// Blocks are stored as JSON rather than rows: they are only ever read as a
/// whole page, never queried across pages, and a schema migration for every new
/// block type would make the builder painful to extend.
export interface PageBlock {
  id: string;
  type: PageBlockType;
  /// Hidden blocks stay in the document but render nothing, so a section can be
  /// switched off without losing its content.
  enabled: boolean;
  /// Block-specific fields. Validated per type at the edge, not here.
  props: Record<string, unknown>;
}

export const PAGE_BLOCK_TYPES = [
  'HERO',
  'SERVICE_INTRO',
  'KEY_HIGHLIGHTS',
  'BENEFITS',
  'HOW_IT_WORKS',
  'OUR_SERVICES',
  'WHY_CHOOSE_US',
  'REVIEWS',
  'FAQS',
  'CTA',
  'GALLERY',
  'TEXT',
  'IMAGE',
  'VIDEO',
  'LIST',
  'ICON_BOX',
  'PRICING_TABLE',
  'TEAM',
  'TESTIMONIALS',
  'CONTACT_FORM',
  'MAP_LOCATION',
  'RELATED_PAGES',
  'COUNTDOWN',
  'DIVIDER',
  'SPACER',
  'CUSTOM_HTML',
] as const;

export type PageBlockType = (typeof PAGE_BLOCK_TYPES)[number];

/// Whether a checklist item passed, needs attention, or blocks indexing.
export type SeoCheckState = 'GOOD' | 'WARN' | 'FAIL';

export interface SeoCheck {
  id: string;
  label: string;
  state: SeoCheckState;
  /// What is wrong and what to do about it, in words an admin can act on.
  detail: string;
  /// Contribution to the 0–100 score when it passes.
  weight: number;
  /// True when failing this should keep the page out of the index entirely,
  /// however good the rest of the score is.
  blocksIndexing?: boolean;
}

export interface SeoReport {
  score: number;
  checks: SeoCheck[];
  /// False when a blocking check failed. The sitemap and the robots directive
  /// both honour this.
  indexable: boolean;
  /// Body word count, surfaced in the admin UI next to the score.
  wordCount: number;
}

export interface PageListFilters {
  search?: string;
  type?: PageType;
  status?: PageStatus;
  serviceId?: string;
  locationId?: string;
  /// 'NEEDS_SEO_FIX' and the index states are derived, not columns.
  bucket?: 'ALL' | 'NEEDS_SEO_FIX' | 'INDEXED' | 'NOT_INDEXED';
  page?: number;
  pageSize?: number;
  sortBy?: 'title' | 'updatedAt' | 'createdAt' | 'seoScore' | 'views';
  sortDir?: 'asc' | 'desc';
}

export interface PageListStats {
  total: number;
  published: number;
  draft: number;
  scheduled: number;
  pendingReview: number;
  trashed: number;
  needsSeoFix: number;
  indexed: number;
  notIndexed: number;
  avgSeoScore: number;
}

/// The shape the public site renders from. Deliberately narrower than the admin
/// record: nothing here is editorial metadata or internal state.
export interface PublicPagePayload {
  slug: string;
  type: PageType;
  title: string;
  seoTitle: string;
  metaDescription: string;
  canonicalUrl: string;
  robots: RobotsDirective;
  ogTitle: string;
  ogDescription: string;
  ogImageUrl: string | null;
  schemaJson: unknown;
  blocks: PageBlock[];
  shortDescription: string | null;
  mainDescription: string | null;
  highlights: string[];
  benefits: string[];
  whatsIncluded: string[];
  faqs: { question: string; answer: string }[];
  featuredImageUrl: string | null;
  featuredImageAlt: string | null;
  /// The card image used when this page is listed elsewhere. Falls back to the
  /// featured image at render time when unset.
  thumbnailUrl: string | null;
  galleryImages: { url: string; alt?: string }[];
  videoUrl: string | null;
  priceAmount: number | null;
  priceNote: string | null;
  ctaText: string | null;
  ctaLink: string | null;
  showWhatsApp: boolean;
  /// Site defaults with this page's own section text laid over them.
  sections: import('./website.sections').PageSections;
  /// Numbers the page's call and WhatsApp buttons use; null hides the button.
  contact: { phone: string | null; whatsapp: string | null };
  /// Approved patient reviews for the page's service. Only these are shown as verified.
  realReviews: { average: number | null; count: number; items: { id: string; author: string; rating: number; text: string; createdAt: string }[] };
  template: string;
  headerStyle: string;
  footerStyle: string;
  showBreadcrumb: boolean;
  customCss: string | null;
  /// A crumb without an href is rendered as plain text: nothing is served at
  /// that path, and linking to a 404 costs more than the link is worth.
  breadcrumb: { label: string; href?: string }[];
  service: { id: string; name: string; description: string | null } | null;
  location: { id: string; name: string; city: string; state: string | null } | null;
  /// Every area the page covers, primary first. Always contains `location`.
  locations: { id: string; name: string; city: string; state: string | null }[];
  /// Other published pages worth linking to. Server-resolved so the links are
  /// in the HTML a crawler receives, which is the only reason they help.
  relatedPages: RelatedPage[];
  /// The admin's own heading for that strip, or null for the default.
  relatedHeading: string | null;
  publishedAt: string | null;
  updatedAt: string;
}

export interface RelatedPage {
  id: string;
  title: string;
  slug: string;
  type: PageType;
  excerpt: string;
  /// The page's own card image, if set.
  thumbnailUrl: string | null;
  /// Its featured photo, the fallback when there is no thumbnail.
  featuredImageUrl: string | null;
  serviceName: string | null;
  areaName: string | null;
}

export interface SitemapEntry {
  loc: string;
  lastmod: string;
  changefreq: string;
  priority: number;
}

export const CHANGE_FREQUENCY_LABEL: Record<ChangeFrequency, string> = {
  ALWAYS: 'always',
  HOURLY: 'hourly',
  DAILY: 'daily',
  WEEKLY: 'weekly',
  MONTHLY: 'monthly',
  YEARLY: 'yearly',
  NEVER: 'never',
};
