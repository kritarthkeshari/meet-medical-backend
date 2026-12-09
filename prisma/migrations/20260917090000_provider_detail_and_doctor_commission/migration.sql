-- Doctor pricing: Docnity's commission on top of the doctor's own fee.
ALTER TABLE "doctor_profiles" ADD COLUMN IF NOT EXISTS "platformCommission" INTEGER NOT NULL DEFAULT 0;

-- The split each doctor booking was sold at.
ALTER TABLE "doctor_bookings" ADD COLUMN IF NOT EXISTS "doctorFee" DECIMAL(10,2);
ALTER TABLE "doctor_bookings" ADD COLUMN IF NOT EXISTS "platformCommission" DECIMAL(10,2);

-- Why a wallet entry exists, and who made it by hand.
ALTER TABLE "wallet_transactions" ADD COLUMN IF NOT EXISTS "note" TEXT;
ALTER TABLE "wallet_transactions" ADD COLUMN IF NOT EXISTS "createdByUserId" TEXT;

-- Cancellations and reschedules, across every booking table.
CREATE TABLE IF NOT EXISTS "booking_events" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "reason" TEXT,
    "fromAt" TIMESTAMP(3),
    "toAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "booking_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "booking_events_bookingId_createdAt_idx" ON "booking_events"("bookingId", "createdAt");
