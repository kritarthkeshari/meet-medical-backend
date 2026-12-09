-- A custom page can now cover several areas.
--
-- "custom_pages"."locationId" stays, and stays meaningful: it is the primary
-- area, the one the slug and the PostalAddress are built from, and it is always
-- the first row here. Keeping it avoids rewriting every read that already joins
-- on it, and schema.org has nowhere to put a second locality anyway.

CREATE TABLE IF NOT EXISTS "custom_page_locations" (
    "pageId"     TEXT    NOT NULL,
    "locationId" TEXT    NOT NULL,
    "sortOrder"  INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "custom_page_locations_pkey" PRIMARY KEY ("pageId", "locationId")
);

CREATE INDEX IF NOT EXISTS "custom_page_locations_locationId_idx"
    ON "custom_page_locations" ("locationId");

DO $$
BEGIN
    ALTER TABLE "custom_page_locations"
      ADD CONSTRAINT "custom_page_locations_pageId_fkey"
      FOREIGN KEY ("pageId") REFERENCES "custom_pages" ("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
    ALTER TABLE "custom_page_locations"
      ADD CONSTRAINT "custom_page_locations_locationId_fkey"
      FOREIGN KEY ("locationId") REFERENCES "locations" ("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Existing pages already have exactly one area. Seed it as their primary so
-- nothing has to special-case a page created before this table existed.
INSERT INTO "custom_page_locations" ("pageId", "locationId", "sortOrder")
SELECT "id", "locationId", 0
  FROM "custom_pages"
 WHERE "locationId" IS NOT NULL
ON CONFLICT DO NOTHING;
