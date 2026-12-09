import { BlogStatus, Prisma, RobotsDirective } from '@prisma/client';
import prisma from '../../utils/prisma';
import { isFirstViewToday } from '../../utils/view-dedupe';
import logger from '../../utils/logger';
import config from '../../config';
import { ConflictError, NotFoundError } from '../../utils/errors';
import { getSeoSettings, mediaUrl, slugify } from '../website/website.service';

/**
 * The blog.
 *
 * Two rules carried over from the website module, for the same reasons:
 *
 *  - **Derived values are computed here, never accepted from a client.** The
 *    reading time, the table of contents and the JSON-LD all come from the
 *    content, so they cannot drift away from it.
 *  - **A published URL is never silently broken.** Renaming a live post's slug
 *    writes a redirect from the old path, because the ranking a URL earned
 *    belongs to the URL and not to the post.
 */

// ─── Shapes ──────────────────────────────────────────────────────────────────

export interface BlogWriteInput {
  title?: string;
  slug?: string;
  status?: BlogStatus;
  excerpt?: string | null;
  content?: string;
  coverImageUrl?: string | null;
  coverImageAlt?: string | null;
  thumbnailUrl?: string | null;
  category?: string | null;
  tags?: string[];
  authorName?: string;
  seoTitle?: string | null;
  metaDescription?: string | null;
  focusKeyword?: string | null;
  canonicalUrl?: string | null;
  robots?: RobotsDirective;
  includeInSitemap?: boolean;
  publishAt?: Date | null;
}

export interface BlogListFilters {
  search?: string;
  status?: BlogStatus;
  category?: string;
  tag?: string;
  page?: number;
  pageSize?: number;
  sortBy?: 'publishedAt' | 'updatedAt' | 'createdAt' | 'title' | 'views';
  sortDir?: 'asc' | 'desc';
}

/// One entry in a post's table of contents.
export interface TocEntry {
  id: string;
  text: string;
  level: 2 | 3;
}

// ─── Derived from the content ────────────────────────────────────────────────

/**
 * The table of contents, read out of the body.
 *
 * Derived rather than stored. An author who renames a heading would otherwise
 * have to remember to rename it in a second place, and a table of contents that
 * disagrees with the page is worse than none: every entry is a link, and a link
 * to an anchor that no longer exists goes nowhere.
 *
 * Anchor ids are made unique by suffixing repeats, because two sections called
 * "Costs" in one post is ordinary and two identical ids is not.
 */
export function buildToc(content: string): TocEntry[] {
  const entries: TocEntry[] = [];
  const used = new Map<string, number>();

  for (const raw of (content ?? '').split('\n')) {
    const line = raw.trim();
    const match = line.match(/^(#{2,3})\s+(.+)$/);
    if (!match) continue;

    const level = match[1].length === 2 ? 2 : 3;
    // Inline markup belongs in the heading, not in the contents entry.
    const text = match[2].replace(/\*\*/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
    if (!text) continue;

    const base = slugify(text) || 'section';
    const seen = used.get(base) ?? 0;
    used.set(base, seen + 1);

    entries.push({ id: seen === 0 ? base : `${base}-${seen + 1}`, text, level: level as 2 | 3 });
  }

  return entries;
}

/**
 * Reading time in whole minutes.
 *
 * 200 words a minute, and never zero: "0 min read" on a real post looks like a
 * bug, and rounding a 30-word note up to one minute costs nobody anything.
 */
export function readingMinutes(content: string): number {
  const words = (content ?? '').trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
}

/// Body text with the markdown stripped, for excerpts and meta descriptions.
function plainText(content: string): string {
  return (content ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{2,3}\s+/gm, '')
    .replace(/\*\*/g, '')
    .replace(/^[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function ensureUniqueSlug(desired: string, excludeId?: string): Promise<string> {
  const base = slugify(desired) || 'post';
  let candidate = base;
  let n = 1;

  for (;;) {
    const clash = await prisma.blogPost.findFirst({
      where: { slug: candidate, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    if (!clash) return candidate;
    n += 1;
    candidate = `${base}-${n}`;
    if (n > 200) throw new ConflictError('Could not find a free URL for this post.');
  }
}

export async function isSlugAvailable(slug: string, excludeId?: string) {
  const normalised = slugify(slug);
  if (!normalised) return { available: false, slug: normalised, reason: 'Slug is empty.' };

  const clash = await prisma.blogPost.findFirst({
    where: { slug: normalised, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { title: true },
  });

  return clash
    ? { available: false, slug: normalised, reason: `Already used by "${clash.title}".` }
    : { available: true, slug: normalised };
}

/**
 * The Article graph a post publishes.
 *
 * `BlogPosting` rather than `Article`: it is the more specific type, and both
 * the author and the publication date are things a search result can show.
 */
async function buildSchema(post: {
  title: string;
  slug: string;
  excerpt: string | null;
  metaDescription: string | null;
  coverImageUrl: string | null;
  thumbnailUrl: string | null;
  authorName: string;
  publishedAt: Date | null;
  updatedAt: Date;
  content: string;
}) {
  const settings = await getSeoSettings();
  const base = settings.siteUrl.replace(/\/$/, '');
  const url = `${base}/blog/${post.slug}`;

  const graph: Record<string, unknown>[] = [
    {
      '@type': 'BlogPosting',
      '@id': `${url}#post`,
      headline: post.title.slice(0, 110),
      description: post.metaDescription || post.excerpt || plainText(post.content).slice(0, 160),
      image: mediaUrl(post.coverImageUrl) ?? mediaUrl(post.thumbnailUrl),
      author: { '@type': 'Person', name: post.authorName },
      publisher: {
        '@type': 'Organization',
        name: settings.siteName,
        url: base,
        logo: settings.defaultOgImageUrl
          ? { '@type': 'ImageObject', url: mediaUrl(settings.defaultOgImageUrl) }
          : undefined,
      },
      datePublished: post.publishedAt?.toISOString(),
      dateModified: post.updatedAt.toISOString(),
      mainEntityOfPage: { '@type': 'WebPage', '@id': url },
      wordCount: plainText(post.content).split(/\s+/).filter(Boolean).length,
    },
    {
      '@type': 'BreadcrumbList',
      '@id': `${url}#breadcrumb`,
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: base },
        { '@type': 'ListItem', position: 2, name: 'Blog', item: `${base}/blog` },
        { '@type': 'ListItem', position: 3, name: post.title },
      ],
    },
  ];

  return { '@context': 'https://schema.org', '@graph': stripUndefined(graph) };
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

// ─── Admin reads ─────────────────────────────────────────────────────────────

const LIST_SELECT = {
  id: true,
  title: true,
  slug: true,
  status: true,
  excerpt: true,
  category: true,
  tags: true,
  authorName: true,
  thumbnailUrl: true,
  coverImageUrl: true,
  readingMinutes: true,
  robots: true,
  includeInSitemap: true,
  views: true,
  publishAt: true,
  publishedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.BlogPostSelect;

export async function listPosts(filters: BlogListFilters) {
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 10));

  const where: Prisma.BlogPostWhereInput = {};
  if (filters.status) where.status = filters.status;
  if (filters.category) where.category = filters.category;
  if (filters.search) {
    where.OR = [
      { title: { contains: filters.search, mode: 'insensitive' } },
      { slug: { contains: filters.search, mode: 'insensitive' } },
      { excerpt: { contains: filters.search, mode: 'insensitive' } },
    ];
  }
  // Tags live in JSON, so this is a containment test rather than a join.
  if (filters.tag) where.tags = { array_contains: [filters.tag] };

  const [items, total, statusCounts, categories] = await Promise.all([
    prisma.blogPost.findMany({
      where,
      select: LIST_SELECT,
      orderBy: { [filters.sortBy ?? 'updatedAt']: filters.sortDir ?? 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.blogPost.count({ where }),
    prisma.blogPost.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.blogPost.findMany({
      where: { category: { not: null } },
      select: { category: true },
      distinct: ['category'],
    }),
  ]);

  const counted = (status: BlogStatus) =>
    statusCounts.find((s) => s.status === status)?._count._all ?? 0;

  return {
    items,
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    stats: {
      total: statusCounts.reduce((n, s) => n + s._count._all, 0),
      published: counted(BlogStatus.PUBLISHED),
      draft: counted(BlogStatus.DRAFT),
      scheduled: counted(BlogStatus.SCHEDULED),
      archived: counted(BlogStatus.ARCHIVED),
    },
    categories: categories.map((c) => c.category!).filter(Boolean).sort(),
  };
}

export async function getPost(id: string) {
  const post = await prisma.blogPost.findUnique({ where: { id } });
  if (!post) throw new NotFoundError('Post not found.');
  return { ...post, toc: buildToc(post.content) };
}

// ─── Writes ──────────────────────────────────────────────────────────────────

export async function createPost(input: BlogWriteInput, userId?: string, fallbackAuthor = 'Docnity') {
  const title = input.title?.trim() || 'Untitled post';
  const slug = await ensureUniqueSlug(input.slug?.trim() || title);
  const content = input.content ?? '';

  const publishing = input.status === BlogStatus.PUBLISHED;

  const created = await prisma.blogPost.create({
    data: {
      title,
      slug,
      status: input.status ?? BlogStatus.DRAFT,
      excerpt: input.excerpt ?? (plainText(content).slice(0, 200) || null),
      content,
      coverImageUrl: input.coverImageUrl ?? null,
      coverImageAlt: input.coverImageAlt ?? null,
      thumbnailUrl: input.thumbnailUrl ?? null,
      category: input.category ?? null,
      tags: (input.tags ?? []) as unknown as Prisma.InputJsonValue,
      authorName: input.authorName?.trim() || fallbackAuthor,
      authorId: userId ?? null,
      readingMinutes: readingMinutes(content),
      seoTitle: input.seoTitle ?? null,
      metaDescription: input.metaDescription ?? null,
      focusKeyword: input.focusKeyword ?? null,
      canonicalUrl: input.canonicalUrl ?? null,
      robots: input.robots ?? RobotsDirective.INDEX_FOLLOW,
      includeInSitemap: input.includeInSitemap ?? true,
      publishAt: input.publishAt ?? null,
      publishedAt: publishing ? new Date() : null,
    },
  });

  const withSchema = await prisma.blogPost.update({
    where: { id: created.id },
    data: { schemaJson: (await buildSchema(created)) as unknown as Prisma.InputJsonValue },
  });

  logger.info(`[blog] Post created: ${withSchema.slug}`);
  return { ...withSchema, toc: buildToc(withSchema.content) };
}

export async function updatePost(id: string, input: BlogWriteInput, userId?: string) {
  const existing = await prisma.blogPost.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError('Post not found.');

  let slug = existing.slug;
  if (input.slug && slugify(input.slug) !== existing.slug) {
    slug = await ensureUniqueSlug(input.slug, id);

    // The old URL keeps whatever authority it earned. Without this the rename
    // is a silent 404 and the ranking goes with it.
    if (existing.status === BlogStatus.PUBLISHED) {
      await prisma.pageRedirect.upsert({
        where: { fromPath: `blog/${existing.slug}` },
        create: { fromPath: `blog/${existing.slug}`, toPath: `blog/${slug}`, statusCode: 301 },
        update: { toPath: `blog/${slug}` },
      });
      logger.info(`[blog] 301 blog/${existing.slug} -> blog/${slug}`);
    }
  }

  const content = input.content ?? existing.content;
  const becomingPublished =
    input.status === BlogStatus.PUBLISHED && existing.status !== BlogStatus.PUBLISHED;

  const data: Prisma.BlogPostUpdateInput = {
    slug,
    readingMinutes: readingMinutes(content),
    ...(userId ? { author: { connect: { id: userId } } } : {}),
  };

  const scalars = [
    'title', 'status', 'excerpt', 'content', 'coverImageUrl', 'coverImageAlt',
    'thumbnailUrl', 'category', 'authorName', 'seoTitle', 'metaDescription',
    'focusKeyword', 'canonicalUrl', 'robots', 'includeInSitemap', 'publishAt',
  ] as const;
  for (const key of scalars) {
    const value = (input as Record<string, unknown>)[key];
    if (value !== undefined) (data as Record<string, unknown>)[key] = value;
  }
  if (input.tags !== undefined) {
    data.tags = (input.tags ?? []) as unknown as Prisma.InputJsonValue;
  }
  if (becomingPublished) {
    data.publishedAt = existing.publishedAt ?? new Date();
    data.publishAt = null;
  }

  const updated = await prisma.blogPost.update({ where: { id }, data });

  const withSchema = await prisma.blogPost.update({
    where: { id },
    data: { schemaJson: (await buildSchema(updated)) as unknown as Prisma.InputJsonValue },
  });

  return { ...withSchema, toc: buildToc(withSchema.content) };
}

export async function setStatus(id: string, status: BlogStatus) {
  const existing = await prisma.blogPost.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError('Post not found.');

  return prisma.blogPost.update({
    where: { id },
    data: {
      status,
      publishedAt:
        status === BlogStatus.PUBLISHED ? existing.publishedAt ?? new Date() : existing.publishedAt,
      publishAt: status === BlogStatus.PUBLISHED ? null : existing.publishAt,
    },
  });
}

export async function deletePost(id: string) {
  const post = await prisma.blogPost.findUnique({ where: { id }, select: { slug: true, status: true } });
  if (!post) throw new NotFoundError('Post not found.');

  // A published URL that simply starts 404ing is a ranking thrown away, so it
  // is pointed at the blog index instead.
  if (post.status === BlogStatus.PUBLISHED) {
    await prisma.pageRedirect
      .upsert({
        where: { fromPath: `blog/${post.slug}` },
        create: { fromPath: `blog/${post.slug}`, toPath: 'blog', statusCode: 301 },
        update: { toPath: 'blog' },
      })
      .catch(() => undefined);
  }

  await prisma.blogPost.delete({ where: { id } });
  return { deleted: true };
}

// ─── Scheduling ──────────────────────────────────────────────────────────────

/**
 * Publishes anything whose scheduled time has passed.
 *
 * Shares the website module's scheduler cadence but stands on its own, so a
 * failure in one does not stop the other.
 */
export async function publishDuePosts() {
  const due = await prisma.blogPost.findMany({
    where: { status: BlogStatus.SCHEDULED, publishAt: { lte: new Date() } },
    select: { id: true, slug: true },
  });

  for (const post of due) {
    await setStatus(post.id, BlogStatus.PUBLISHED);
    logger.info(`[blog] Scheduled post published: ${post.slug}`);
  }
  return due.length;
}

// ─── Public reads ────────────────────────────────────────────────────────────

const PUBLIC_CARD = {
  title: true,
  slug: true,
  excerpt: true,
  category: true,
  tags: true,
  authorName: true,
  thumbnailUrl: true,
  coverImageUrl: true,
  readingMinutes: true,
  publishedAt: true,
} satisfies Prisma.BlogPostSelect;

function toCard(post: Prisma.BlogPostGetPayload<{ select: typeof PUBLIC_CARD }>) {
  return {
    title: post.title,
    slug: post.slug,
    excerpt: post.excerpt ?? '',
    category: post.category,
    tags: (post.tags as string[]) ?? [],
    authorName: post.authorName,
    imageUrl: mediaUrl(post.thumbnailUrl) ?? mediaUrl(post.coverImageUrl) ?? null,
    readingMinutes: post.readingMinutes,
    publishedAt: post.publishedAt?.toISOString() ?? null,
  };
}

export async function listPublicPosts(params: {
  page?: number;
  pageSize?: number;
  category?: string;
  tag?: string;
  search?: string;
}) {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(24, Math.max(1, params.pageSize ?? 9));

  const where: Prisma.BlogPostWhereInput = { status: BlogStatus.PUBLISHED };
  if (params.category) where.category = params.category;
  if (params.tag) where.tags = { array_contains: [params.tag] };
  if (params.search) {
    where.OR = [
      { title: { contains: params.search, mode: 'insensitive' } },
      { excerpt: { contains: params.search, mode: 'insensitive' } },
    ];
  }

  const [posts, total, categories] = await Promise.all([
    prisma.blogPost.findMany({
      where,
      select: PUBLIC_CARD,
      orderBy: { publishedAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.blogPost.count({ where }),
    prisma.blogPost.groupBy({
      by: ['category'],
      where: { status: BlogStatus.PUBLISHED, category: { not: null } },
      _count: { _all: true },
    }),
  ]);

  return {
    posts: posts.map(toCard),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    categories: categories
      .map((c) => ({ name: c.category!, count: c._count._all }))
      .sort((a, b) => b.count - a.count),
  };
}

export async function getPublicPost(slug: string) {
  const normalised = slugify(slug);

  const post = await prisma.blogPost.findFirst({
    where: { slug: normalised, status: BlogStatus.PUBLISHED },
  });

  if (!post) {
    const redirect = await prisma.pageRedirect.findUnique({ where: { fromPath: `blog/${normalised}` } });
    if (redirect) {
      await prisma.pageRedirect
        .update({ where: { id: redirect.id }, data: { hits: { increment: 1 } } })
        .catch(() => undefined);
      return { redirectTo: `/${redirect.toPath}`, statusCode: redirect.statusCode };
    }
    throw new NotFoundError('Post not found.');
  }

  const settings = await getSeoSettings();
  const base = settings.siteUrl.replace(/\/$/, '');

  // Newest posts sharing this one's category, then anything recent. A reader
  // who finished an article is looking for the next one, and a crawler
  // following the links gets a path through the archive.
  const related = await prisma.blogPost.findMany({
    where: {
      status: BlogStatus.PUBLISHED,
      id: { not: post.id },
      ...(post.category ? { category: post.category } : {}),
    },
    select: PUBLIC_CARD,
    orderBy: { publishedAt: 'desc' },
    take: 3,
  });

  return {
    post: {
      title: post.title,
      slug: post.slug,
      seoTitle: post.seoTitle || post.title,
      metaDescription: post.metaDescription || post.excerpt || plainText(post.content).slice(0, 160),
      canonicalUrl: post.canonicalUrl || `${base}/blog/${post.slug}`,
      robots: post.robots,
      excerpt: post.excerpt ?? '',
      content: post.content,
      coverImageUrl: mediaUrl(post.coverImageUrl) ?? null,
      coverImageAlt: post.coverImageAlt,
      category: post.category,
      tags: (post.tags as string[]) ?? [],
      authorName: post.authorName,
      readingMinutes: post.readingMinutes,
      toc: buildToc(post.content),
      schemaJson: post.schemaJson,
      publishedAt: post.publishedAt?.toISOString() ?? null,
      updatedAt: post.updatedAt.toISOString(),
      related: related.map(toCard),
    },
  };
}

/// Blog URLs for sitemap.xml. Same indexability rules as the custom pages.
export async function getBlogSitemapEntries() {
  const settings = await getSeoSettings();
  const base = settings.siteUrl.replace(/\/$/, '');

  const posts = await prisma.blogPost.findMany({
    where: {
      status: BlogStatus.PUBLISHED,
      includeInSitemap: true,
      robots: { in: [RobotsDirective.INDEX_FOLLOW, RobotsDirective.INDEX_NOFOLLOW] },
    },
    select: { slug: true, updatedAt: true, publishedAt: true },
    orderBy: { publishedAt: 'desc' },
  });

  return posts.map((p) => ({
    loc: `${base}/blog/${p.slug}`,
    lastmod: (p.updatedAt ?? p.publishedAt ?? new Date()).toISOString(),
    changefreq: 'monthly',
    priority: 0.7,
  }));
}

/// Fire-and-forget from the public page, same as the custom pages, and counted
/// once per visitor per day in the same way.
export async function recordPostView(slug: string, ip?: string) {
  if (!(await isFirstViewToday(`blog:${slugify(slug)}`, ip))) return;
  await prisma.blogPost
    .updateMany({ where: { slug: slugify(slug) }, data: { views: { increment: 1 } } })
    .catch(() => undefined);
}

export { config };
