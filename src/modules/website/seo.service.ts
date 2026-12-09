import { PageBlock, SeoCheck, SeoReport } from './website.types';

/**
 * Scores a page the way a search engine would judge it, and refuses to call a
 * page indexable when it would do more harm than good.
 *
 * The score in the admin UI is not decoration. Three of these checks can block
 * indexing outright, and they are the three that decide whether a few hundred
 * service×location pages become an asset or a penalty:
 *
 *  - **Thin content.** A page with 120 words of boilerplate has nothing to rank
 *    for. Google's guidance on this is explicit and long-standing.
 *  - **Near-duplicate content.** A set of pages that differ only by a swapped
 *    place name is what the spam policy calls a doorway page. Sites doing this
 *    at scale get filtered, and sometimes manually actioned. `uniquenessRatio`
 *    is computed against the page's siblings, so the admin finds out before
 *    publishing rather than after a traffic collapse.
 *  - **Missing title or description.** Not fatal to a single page, but a set of
 *    pages sharing one title competes with itself.
 *
 * Everything else is weighted advice.
 */

export interface ScoreInput {
  title: string;
  slug: string;
  seoTitle?: string | null;
  metaDescription?: string | null;
  focusKeyword?: string | null;
  secondaryKeywords?: string[];
  h2Titles?: string[];
  shortDescription?: string | null;
  mainDescription?: string | null;
  blocks?: PageBlock[];
  faqs?: { question: string; answer: string }[];
  highlights?: string[];
  benefits?: string[];
  featuredImageUrl?: string | null;
  featuredImageAlt?: string | null;
  galleryImages?: { url: string; alt?: string }[];
  canonicalUrl?: string | null;
  schemaType?: string | null;
  ctaLink?: string | null;
  /// Body text of sibling pages (same service, or same location), used for the
  /// duplicate-content check. Pass an empty array to skip it.
  siblingBodies?: string[];
  /// Site-wide thresholds, from SeoSetting.
  minIndexableScore?: number;
  minIndexableWords?: number;
}

const DEFAULT_MIN_SCORE = 70;
const DEFAULT_MIN_WORDS = 600;

/** Every scrap of body copy the page will actually render, as one string. */
export function extractBodyText(input: ScoreInput): string {
  const parts: string[] = [
    input.shortDescription ?? '',
    input.mainDescription ?? '',
    ...(input.highlights ?? []),
    ...(input.benefits ?? []),
    ...(input.faqs ?? []).flatMap((f) => [f.question, f.answer]),
    ...(input.h2Titles ?? []),
  ];

  for (const block of input.blocks ?? []) {
    if (!block?.enabled) continue;
    parts.push(collectStrings(block.props));
  }

  return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

/** Pulls every string out of a block's props, however deeply nested. */
function collectStrings(value: unknown, depth = 0): string {
  if (depth > 6) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return '';
  if (Array.isArray(value)) {
    return value.map((v) => collectStrings(v, depth + 1)).join(' ');
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      // URLs and ids are not prose; counting them would inflate the word count.
      .filter(([key]) => !/^(id|type|url|href|src|icon|color|link)$/i.test(key))
      .map(([, v]) => collectStrings(v, depth + 1))
      .join(' ');
  }
  return '';
}

/// The three check constructors, so each rule below reads as one line.
function good(id: string, label: string, detail: string, weight: number): SeoCheck {
  return { id, label, state: 'GOOD', detail, weight };
}

function warn(id: string, label: string, detail: string, weight: number): SeoCheck {
  return { id, label, state: 'WARN', detail, weight };
}

function fail(
  id: string,
  label: string,
  detail: string,
  weight: number,
  blocksIndexing = false,
): SeoCheck {
  return { id, label, state: 'FAIL', detail, weight, blocksIndexing };
}

export function countWords(text: string): number {
  if (!text.trim()) return 0;
  return text.trim().split(/\s+/).length;
}

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function contains(haystack: string | null | undefined, needle: string): boolean {
  if (!haystack || !needle) return false;
  return normalise(haystack).includes(normalise(needle));
}

/**
 * How much of this page's wording is its own, against its closest siblings.
 *
 * Shingled on word triples rather than single words: "injection at home in
 * andheri" and "injection at home in bandra" share almost every word, and a
 * unigram comparison would call them 90% identical whatever else changed.
 * Triples only match when a whole phrase is reused, which is what actually
 * makes two pages read as the same page.
 *
 * Returns 1 when there is nothing to compare against.
 */
export function uniquenessRatio(body: string, siblings: string[]): number {
  const own = shingles(body);
  if (own.size === 0 || siblings.length === 0) return 1;

  let worstOverlap = 0;
  for (const sibling of siblings) {
    const other = shingles(sibling);
    if (other.size === 0) continue;
    let shared = 0;
    for (const s of own) if (other.has(s)) shared++;
    worstOverlap = Math.max(worstOverlap, shared / own.size);
  }
  return 1 - worstOverlap;
}

function shingles(text: string, size = 3): Set<string> {
  const words = normalise(text).split(' ').filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i + size <= words.length; i++) {
    out.add(words.slice(i, i + size).join(' '));
  }
  return out;
}

export function scorePage(input: ScoreInput): SeoReport {
  const minScore = input.minIndexableScore ?? DEFAULT_MIN_SCORE;
  const minWords = input.minIndexableWords ?? DEFAULT_MIN_WORDS;

  const body = extractBodyText(input);
  const wordCount = countWords(body);
  const keyword = (input.focusKeyword ?? '').trim();
  const seoTitle = (input.seoTitle ?? input.title ?? '').trim();
  const metaDescription = (input.metaDescription ?? '').trim();

  const checks: SeoCheck[] = [];

  // ── Title ─────────────────────────────────────────────────────────────────
  checks.push(
    !seoTitle
      ? fail('seoTitle', 'SEO Title', 'No title set. Search results will fall back to whatever Google picks.', 10, true)
      : seoTitle.length > 60
        ? warn('seoTitle', 'SEO Title', `${seoTitle.length} characters — over 60 will be truncated in results.`, 10)
        : seoTitle.length < 25
          ? warn('seoTitle', 'SEO Title', `Only ${seoTitle.length} characters. There is room to say more.`, 10)
          : good('seoTitle', 'SEO Title', `${seoTitle.length} characters.`, 10),
  );

  // ── Meta description ──────────────────────────────────────────────────────
  checks.push(
    !metaDescription
      ? fail('metaDescription', 'Meta Description', 'Not set. Google will invent one from the page body.', 10, true)
      : metaDescription.length > 160
        ? warn('metaDescription', 'Meta Description', `${metaDescription.length} characters — over 160 gets cut off.`, 10)
        : metaDescription.length < 70
          ? warn('metaDescription', 'Meta Description', `Only ${metaDescription.length} characters. Aim for 120–160.`, 10)
          : good('metaDescription', 'Meta Description', `${metaDescription.length} characters.`, 10),
  );

  // ── Focus keyword ─────────────────────────────────────────────────────────
  if (!keyword) {
    checks.push(warn('focusKeyword', 'Focus Keyword', 'Not set, so nothing below can be checked against it.', 8));
    checks.push(warn('keywordInTitle', 'Keyword in Title', 'Set a focus keyword first.', 6));
    checks.push(warn('keywordInSlug', 'Keyword in URL', 'Set a focus keyword first.', 5));
    checks.push(warn('keywordInBody', 'Keyword in Content', 'Set a focus keyword first.', 6));
  } else {
    checks.push(good('focusKeyword', 'Focus Keyword', `Targeting "${keyword}".`, 8));

    checks.push(
      contains(seoTitle, keyword)
        ? good('keywordInTitle', 'Keyword in Title', 'The title contains the focus keyword.', 6)
        : warn('keywordInTitle', 'Keyword in Title', `"${keyword}" does not appear in the SEO title.`, 6),
    );

    checks.push(
      contains(input.slug.replace(/-/g, ' '), keyword)
        ? good('keywordInSlug', 'Keyword in URL', 'The slug contains the focus keyword.', 5)
        : warn('keywordInSlug', 'Keyword in URL', `"${keyword}" does not appear in the URL.`, 5),
    );

    const density = keywordDensity(body, keyword);
    checks.push(
      density === 0
        ? fail('keywordInBody', 'Keyword in Content', `"${keyword}" never appears in the page body.`, 6)
        : density > 3.5
          ? warn('keywordInBody', 'Keyword in Content', `Used in ${density.toFixed(1)}% of the copy — that reads as stuffing.`, 6)
          : good('keywordInBody', 'Keyword in Content', `Natural density (${density.toFixed(1)}%).`, 6),
    );
  }

  // ── H1 ────────────────────────────────────────────────────────────────────
  checks.push(
    input.title?.trim()
      ? input.title.length > 70
        ? warn('h1', 'H1 Heading', `${input.title.length} characters is long for a heading.`, 6)
        : good('h1', 'H1 Heading', 'Set.', 6)
      : fail('h1', 'H1 Heading', 'Every page needs one H1.', 6),
  );

  // ── Subheadings ───────────────────────────────────────────────────────────
  const h2Count = (input.h2Titles ?? []).filter((h) => h?.trim()).length;
  checks.push(
    h2Count >= 3
      ? good('headings', 'Subheadings', `${h2Count} H2 sections.`, 5)
      : warn('headings', 'Subheadings', `Only ${h2Count} H2 headings. Three or more helps both readers and crawlers.`, 5),
  );

  // ── Content depth ─────────────────────────────────────────────────────────
  checks.push(
    wordCount >= minWords
      ? good('contentLength', 'Content Length', `${wordCount} words.`, 12)
      : wordCount >= minWords / 2
        ? warn('contentLength', 'Content Length', `${wordCount} words — below the ${minWords} this site expects.`, 12)
        : fail(
            'contentLength',
            'Content Length',
            `Only ${wordCount} words. A page this thin has nothing to rank for and will not be indexed.`,
            12,
            true,
          ),
  );

  // ── Uniqueness ────────────────────────────────────────────────────────────
  const siblings = input.siblingBodies ?? [];
  if (siblings.length === 0) {
    checks.push(good('uniqueness', 'Content Uniqueness', 'No comparable pages yet.', 12));
  } else {
    const unique = uniquenessRatio(body, siblings);
    const pct = Math.round(unique * 100);
    checks.push(
      unique >= 0.5
        ? good('uniqueness', 'Content Uniqueness', `${pct}% of the wording is unique to this page.`, 12)
        : unique >= 0.3
          ? warn(
              'uniqueness',
              'Content Uniqueness',
              `Only ${pct}% unique against a similar page. Rewrite the body for this location rather than swapping the name.`,
              12,
            )
          : fail(
              'uniqueness',
              'Content Uniqueness',
              `Just ${pct}% unique — this reads as a duplicate of another page. Publishing sets like this is what Google treats as doorway pages.`,
              12,
              true,
            ),
    );
  }

  // ── Images ────────────────────────────────────────────────────────────────
  const gallery = input.galleryImages ?? [];
  const missingAlt =
    (input.featuredImageUrl && !input.featuredImageAlt?.trim() ? 1 : 0) +
    gallery.filter((g) => !g.alt?.trim()).length;
  checks.push(
    !input.featuredImageUrl && gallery.length === 0
      ? warn('images', 'Images', 'No images. Pages with images hold attention longer.', 5)
      : missingAlt > 0
        ? warn('images', 'Image Alt Text', `${missingAlt} image(s) have no alt text.`, 5)
        : good('images', 'Image Alt Text', 'Every image has alt text.', 5),
  );

  // ── Internal links ────────────────────────────────────────────────────────
  const links = countInternalLinks(input);
  checks.push(
    links >= 2
      ? good('internalLinks', 'Internal Links', `${links} internal links.`, 6)
      : warn('internalLinks', 'Internal Links', `${links} internal link(s). Link to related services or nearby areas.`, 6),
  );

  // ── Structured data ───────────────────────────────────────────────────────
  checks.push(
    input.schemaType
      ? good('schema', 'Schema Markup', `${input.schemaType} structured data.`, 7)
      : warn('schema', 'Schema Markup', 'No schema type chosen. This is what produces rich results.', 7),
  );

  // ── FAQ ───────────────────────────────────────────────────────────────────
  const faqCount = (input.faqs ?? []).filter((f) => f?.question?.trim() && f?.answer?.trim()).length;
  checks.push(
    faqCount >= 3
      ? good('faq', 'FAQ Section', `${faqCount} questions answered.`, 4)
      : warn('faq', 'FAQ Section', `${faqCount} FAQ(s). Three or more can win an FAQ rich result.`, 4),
  );

  // ── Canonical ─────────────────────────────────────────────────────────────
  checks.push(
    input.canonicalUrl?.trim()
      ? good('canonical', 'Canonical URL', 'Set.', 4)
      : warn('canonical', 'Canonical URL', 'Not set. It will default to this page’s own URL.', 4),
  );

  const earned = checks.reduce((sum, c) => sum + (c.state === 'GOOD' ? c.weight : c.state === 'WARN' ? c.weight * 0.5 : 0), 0);
  const possible = checks.reduce((sum, c) => sum + c.weight, 0);
  const score = possible === 0 ? 0 : Math.round((earned / possible) * 100);

  const blocked = checks.some((c) => c.blocksIndexing && c.state === 'FAIL');
  const indexable = !blocked && score >= minScore;

  return { score, checks, indexable, wordCount };
}

function keywordDensity(body: string, keyword: string): number {
  const words = normalise(body).split(' ').filter(Boolean);
  if (words.length === 0) return 0;
  const key = normalise(keyword);
  if (!key) return 0;
  const keyWords = key.split(' ').length;
  let hits = 0;
  for (let i = 0; i + keyWords <= words.length; i++) {
    if (words.slice(i, i + keyWords).join(' ') === key) hits++;
  }
  return (hits * keyWords * 100) / words.length;
}

/** Links to other pages on this site, from the CTA and from any block prop. */
function countInternalLinks(input: ScoreInput): number {
  let count = 0;
  const isInternal = (href: string) => href.startsWith('/') || href.includes('docnity');

  if (input.ctaLink?.trim() && isInternal(input.ctaLink)) count++;

  const scan = (value: unknown, depth = 0): void => {
    if (depth > 6 || !value) return;
    if (Array.isArray(value)) return value.forEach((v) => scan(v, depth + 1));
    if (typeof value === 'object') {
      for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        if (/^(href|link|url)$/i.test(key) && typeof v === 'string' && isInternal(v)) count++;
        else scan(v, depth + 1);
      }
    }
  };
  (input.blocks ?? []).forEach((b) => scan(b.props));

  // Markdown and HTML links written into the body copy count too.
  const body = `${input.mainDescription ?? ''}`;
  count += (body.match(/\]\(\/[^)]+\)/g) ?? []).length;
  count += (body.match(/href="\/[^"]+"/g) ?? []).length;

  return count;
}
