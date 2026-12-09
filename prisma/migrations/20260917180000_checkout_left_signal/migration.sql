-- A patient leaving the booking screen without booking is recorded, and raised
-- as a lead after a short wait rather than after the long quiet period.
ALTER TABLE "checkout_intents" ADD COLUMN IF NOT EXISTS "leftAt" TIMESTAMP(3);
ALTER TABLE "lead_settings" ADD COLUMN IF NOT EXISTS "leftAfterMinutes" INTEGER NOT NULL DEFAULT 5;
