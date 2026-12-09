ALTER TABLE "nursing_services" ADD COLUMN "images" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
UPDATE "nursing_services" SET "images" = ARRAY["iconUrl"] WHERE "iconUrl" IS NOT NULL AND TRIM("iconUrl") <> '';
