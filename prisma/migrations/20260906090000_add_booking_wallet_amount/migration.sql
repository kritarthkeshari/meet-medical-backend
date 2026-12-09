-- AlterTable
-- How much of the booking was settled from the patient's wallet, so every
-- screen can show the split rather than one total that hides a part payment.
ALTER TABLE "service_bookings" ADD COLUMN IF NOT EXISTS "walletAmount" DECIMAL(10,2) NOT NULL DEFAULT 0.00;
