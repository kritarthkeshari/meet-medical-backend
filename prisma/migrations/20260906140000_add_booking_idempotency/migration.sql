-- AlterTable
-- One checkout attempt, one booking: a retry after a lost response finds the
-- booking already made rather than creating a second and charging again.
ALTER TABLE "service_bookings" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "service_bookings_idempotencyKey_key" ON "service_bookings"("idempotencyKey");
