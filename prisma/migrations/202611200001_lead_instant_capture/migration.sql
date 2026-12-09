-- Instant lead capture: service-detail views and sign-ins raise a lead at once,
-- and lead lists sort by the patient's latest activity.
-- Additive and safe to run twice (the production DB was built with `db push`,
-- so apply by hand with `prisma db execute`, wrapped in BEGIN/COMMIT).
-- NOTE: ALTER TYPE ... ADD VALUE cannot be used in the same transaction as a
-- statement that uses the new value; nothing below uses it, so this is fine.

ALTER TYPE "LeadTrigger" ADD VALUE IF NOT EXISTS 'SERVICE_VIEWED';

ALTER TABLE "crm_leads" ADD COLUMN IF NOT EXISTS "viewCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "crm_leads" ADD COLUMN IF NOT EXISTS "lastViewedAt" TIMESTAMP(3);
ALTER TABLE "crm_leads" ADD COLUMN IF NOT EXISTS "lastActivityAt" TIMESTAMP(3);
-- Existing leads: their last activity is the last time the row changed.
UPDATE "crm_leads" SET "lastActivityAt" = COALESCE("updatedAt", "createdAt") WHERE "lastActivityAt" IS NULL;
ALTER TABLE "crm_leads" ALTER COLUMN "lastActivityAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "crm_leads" ALTER COLUMN "lastActivityAt" SET NOT NULL;
CREATE INDEX IF NOT EXISTS "crm_leads_lastActivityAt_idx" ON "crm_leads"("lastActivityAt" DESC);

ALTER TABLE "lead_settings" ADD COLUMN IF NOT EXISTS "captureServiceViews" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "lead_settings" ALTER COLUMN "signupNoBookingHours" SET DEFAULT 0;
-- Only the untouched old default moves to "at once"; a value an admin chose stays.
UPDATE "lead_settings" SET "signupNoBookingHours" = 0 WHERE "signupNoBookingHours" = 24;
