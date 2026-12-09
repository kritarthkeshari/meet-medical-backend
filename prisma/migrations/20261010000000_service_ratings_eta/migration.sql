ALTER TABLE "nursing_services" ADD COLUMN "reviewCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "ratingConfig" JSONB, ADD COLUMN "eta" TEXT;
ALTER TABLE "reviews" ADD COLUMN "providerRating" INTEGER;
UPDATE "reviews" SET "providerRating" = "rating" WHERE "staffProfileId" IS NOT NULL;
UPDATE "reviews" r SET "nursingServiceId" = n."nursingServiceId"
FROM "nursing_requests" n WHERE r."nursingRequestId" = n.id AND r."nursingServiceId" IS NULL;
UPDATE "nursing_services" SET "rating" = 0, "reviewCount" = 0;
UPDATE "nursing_services" s SET "rating" = a.average, "reviewCount" = a.count
FROM (SELECT "nursingServiceId", AVG(rating)::double precision AS average, COUNT(*)::integer AS count
  FROM reviews WHERE status = 'APPROVED' AND "nursingServiceId" IS NOT NULL GROUP BY "nursingServiceId") a
WHERE s.id = a."nursingServiceId";
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_provider_rating_range" CHECK ("providerRating" BETWEEN 1 AND 5);
CREATE INDEX "reviews_nursingServiceId_status_idx" ON "reviews"("nursingServiceId", "status");
CREATE INDEX "reviews_staffProfileId_status_idx" ON "reviews"("staffProfileId", "status");
