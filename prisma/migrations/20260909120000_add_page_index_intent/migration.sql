-- Separates what an admin asked for from what the scorer decided.
--
-- Before this, both lived in "robots"/"includeInSitemap". The scorer tightens a
-- page that fails a blocking check to NOINDEX, which then reads back on the next
-- write as an explicit admin choice, so the page could never be promoted again
-- once its content was fixed. Existing rows are backfilled with INDEX_FOLLOW /
-- true rather than their current effective value, for exactly that reason:
-- copying the demoted value across would preserve the latch it exists to break.

ALTER TABLE "custom_pages"
  ADD COLUMN IF NOT EXISTS "robotsIntent" "RobotsDirective" NOT NULL DEFAULT 'INDEX_FOLLOW',
  ADD COLUMN IF NOT EXISTS "sitemapIntent" BOOLEAN NOT NULL DEFAULT true;

-- A page an admin deliberately hid while it was passing every check is the one
-- case where the effective value really was the intent, so carry that across.
UPDATE "custom_pages"
   SET "robotsIntent" = "robots"
 WHERE "robots" IN ('NOINDEX_FOLLOW', 'NOINDEX_NOFOLLOW')
   AND "seoScore" >= 70;
