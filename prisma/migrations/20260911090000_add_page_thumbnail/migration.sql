-- A card image for a custom page.
--
-- Separate from "featuredImageUrl": that one is a hero, sized and cropped to be
-- read wide, and it rarely survives being squeezed into a card. Pages without a
-- thumbnail fall back to the featured image at render time, so nothing has to
-- be backfilled here.
ALTER TABLE "custom_pages" ADD COLUMN IF NOT EXISTS "thumbnailUrl" TEXT;
