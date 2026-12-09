-- Hand-picked internal links between custom pages.
--
-- Rows rather than an array of ids on the page: deleting a page cascades its
-- links away, where an array would keep ids that point at nothing and quietly
-- shrink the strip it feeds.

CREATE TABLE IF NOT EXISTS "custom_page_links" (
    "fromPageId" TEXT    NOT NULL,
    "toPageId"   TEXT    NOT NULL,
    "sortOrder"  INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "custom_page_links_pkey" PRIMARY KEY ("fromPageId", "toPageId")
);

CREATE INDEX IF NOT EXISTS "custom_page_links_toPageId_idx" ON "custom_page_links" ("toPageId");

DO $$ BEGIN
  ALTER TABLE "custom_page_links"
    ADD CONSTRAINT "custom_page_links_fromPageId_fkey"
    FOREIGN KEY ("fromPageId") REFERENCES "custom_pages" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "custom_page_links"
    ADD CONSTRAINT "custom_page_links_toPageId_fkey"
    FOREIGN KEY ("toPageId") REFERENCES "custom_pages" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- A page linking to itself is never useful and would show as its own
-- "explore more" card.
DO $$ BEGIN
  ALTER TABLE "custom_page_links"
    ADD CONSTRAINT "custom_page_links_not_self" CHECK ("fromPageId" <> "toPageId");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "custom_pages"
  ADD COLUMN IF NOT EXISTS "relatedHeading"  TEXT,
  ADD COLUMN IF NOT EXISTS "relatedAutoFill" BOOLEAN NOT NULL DEFAULT true;
