-- What a home-care service's price does not cover.
ALTER TABLE "nursing_services" ADD COLUMN IF NOT EXISTS "notIncluded" JSONB;
