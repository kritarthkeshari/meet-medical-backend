import { z } from 'zod';
import { BlogStatus, RobotsDirective } from '@prisma/client';

/**
 * What a client may send.
 *
 * Absent by design: `readingMinutes`, `schemaJson`, `publishedAt` and `views`.
 * All four are derived from the content or from an action, and a value the
 * browser could set is a value that means nothing.
 */

const postBody = z.object({
  title: z.string().min(1, 'A post needs a title.').max(200).optional(),
  slug: z.string().max(160).optional(),
  status: z.nativeEnum(BlogStatus).optional(),
  excerpt: z.string().max(500).nullable().optional(),
  content: z.string().max(200000).optional(),

  // Either a full URL or a bare S3 key from the uploader, so no url() here.
  coverImageUrl: z.string().max(1000).nullable().optional(),
  coverImageAlt: z.string().max(200).nullable().optional(),
  thumbnailUrl: z.string().max(1000).nullable().optional(),

  category: z.string().max(60).nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  authorName: z.string().max(80).optional(),

  seoTitle: z.string().max(120).nullable().optional(),
  metaDescription: z.string().max(320).nullable().optional(),
  focusKeyword: z.string().max(120).nullable().optional(),
  canonicalUrl: z.string().max(1000).nullable().optional(),
  robots: z.nativeEnum(RobotsDirective).optional(),
  includeInSitemap: z.boolean().optional(),
  publishAt: z.coerce.date().nullable().optional(),
});

export const createPostSchema = z.object({
  body: postBody.refine((b) => !!b.title?.trim(), { message: 'A post needs a title.' }),
});

export const updatePostSchema = z.object({
  body: postBody,
  params: z.object({ id: z.string().uuid('Valid post id required') }),
});

export const postIdSchema = z.object({
  params: z.object({ id: z.string().uuid('Valid post id required') }),
});

export const setStatusSchema = z.object({
  body: z.object({ status: z.nativeEnum(BlogStatus) }),
  params: z.object({ id: z.string().uuid('Valid post id required') }),
});

export const listPostsSchema = z.object({
  query: z.object({
    search: z.string().max(200).optional(),
    status: z.nativeEnum(BlogStatus).optional(),
    category: z.string().max(60).optional(),
    tag: z.string().max(40).optional(),
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).optional(),
    sortBy: z.enum(['publishedAt', 'updatedAt', 'createdAt', 'title', 'views']).optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  }),
});

export const publicListSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(24).optional(),
    category: z.string().max(60).optional(),
    tag: z.string().max(40).optional(),
    search: z.string().max(200).optional(),
  }),
});

export const slugCheckSchema = z.object({
  query: z.object({
    slug: z.string().min(1, 'Slug is required'),
    excludeId: z.string().uuid().optional(),
  }),
});

export const recordViewSchema = z.object({
  body: z.object({ slug: z.string().min(1) }),
});
