-- Admin-controlled recurring visit schedule per nursing service.
ALTER TABLE "nursing_services" ADD COLUMN IF NOT EXISTS "recurringConfig" JSONB;
