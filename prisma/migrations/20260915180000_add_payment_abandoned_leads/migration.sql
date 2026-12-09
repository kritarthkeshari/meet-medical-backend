-- Leads for patients who reach payment and leave without paying.
ALTER TYPE "LeadTrigger" ADD VALUE IF NOT EXISTS 'PAYMENT_ABANDONED';
ALTER TABLE "lead_settings" ADD COLUMN IF NOT EXISTS "capturePayment" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "lead_settings" ADD COLUMN IF NOT EXISTS "paymentAbandonAfterMinutes" INTEGER NOT NULL DEFAULT 15;
ALTER TABLE "checkout_intents" ADD COLUMN IF NOT EXISTS "paymentState" TEXT;
ALTER TABLE "checkout_intents" ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT;
ALTER TABLE "checkout_intents" ADD COLUMN IF NOT EXISTS "paymentAt" TIMESTAMP(3);
