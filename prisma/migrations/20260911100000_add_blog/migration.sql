-- The blog.
--
-- A separate table from custom_pages rather than another page type: posts are
-- listed chronologically, carry a visible author and date, and emit Article
-- schema. Sharing one table would put a filter on every query on both sides and
-- make half the columns nullable for whichever half was not using them.

DO $$ BEGIN
  CREATE TYPE "BlogStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'PUBLISHED', 'ARCHIVED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "blog_posts" (
    "id"               TEXT NOT NULL,
    "title"            TEXT NOT NULL,
    "slug"             TEXT NOT NULL,
    "status"           "BlogStatus" NOT NULL DEFAULT 'DRAFT',
    "excerpt"          TEXT,
    "content"          TEXT NOT NULL,
    "coverImageUrl"    TEXT,
    "coverImageAlt"    TEXT,
    "thumbnailUrl"     TEXT,
    "category"         TEXT,
    "tags"             JSONB NOT NULL DEFAULT '[]',
    "authorName"       TEXT NOT NULL,
    "authorId"         TEXT,
    "readingMinutes"   INTEGER NOT NULL DEFAULT 1,
    "seoTitle"         TEXT,
    "metaDescription"  TEXT,
    "focusKeyword"     TEXT,
    "canonicalUrl"     TEXT,
    "robots"           "RobotsDirective" NOT NULL DEFAULT 'INDEX_FOLLOW',
    "includeInSitemap" BOOLEAN NOT NULL DEFAULT true,
    "schemaJson"       JSONB,
    "views"            INTEGER NOT NULL DEFAULT 0,
    "publishAt"        TIMESTAMP(3),
    "publishedAt"      TIMESTAMP(3),
    "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"        TIMESTAMP(3) NOT NULL,

    CONSTRAINT "blog_posts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "blog_posts_slug_key" ON "blog_posts" ("slug");
CREATE INDEX IF NOT EXISTS "blog_posts_status_publishedAt_idx" ON "blog_posts" ("status", "publishedAt");
CREATE INDEX IF NOT EXISTS "blog_posts_category_idx" ON "blog_posts" ("category");

-- The byline is stored on the row as well, so a deleted account leaves the post
-- readable rather than authorless.
DO $$ BEGIN
  ALTER TABLE "blog_posts"
    ADD CONSTRAINT "blog_posts_authorId_fkey"
    FOREIGN KEY ("authorId") REFERENCES "users" ("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
