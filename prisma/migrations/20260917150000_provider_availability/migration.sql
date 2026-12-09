-- Providers are taken out of service, never deleted.
ALTER TYPE "UserStatus" ADD VALUE IF NOT EXISTS 'SUSPENDED';

ALTER TABLE "staff_profiles" ADD COLUMN IF NOT EXISTS "isPublished" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "staff_profiles" ADD COLUMN IF NOT EXISTS "unpublishedReason" TEXT;
ALTER TABLE "staff_profiles" ADD COLUMN IF NOT EXISTS "suspensionReason" TEXT;
ALTER TABLE "staff_profiles" ADD COLUMN IF NOT EXISTS "suspendedUntil" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "provider_status_events" (
    "id" TEXT NOT NULL,
    "staffProfileId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "reason" TEXT,
    "suspendedUntil" TIMESTAMP(3),
    "adminUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "provider_status_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "provider_status_events_staffProfileId_createdAt_idx"
    ON "provider_status_events"("staffProfileId", "createdAt");

DO $$ BEGIN
    ALTER TABLE "provider_status_events"
        ADD CONSTRAINT "provider_status_events_staffProfileId_fkey"
        FOREIGN KEY ("staffProfileId") REFERENCES "staff_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
