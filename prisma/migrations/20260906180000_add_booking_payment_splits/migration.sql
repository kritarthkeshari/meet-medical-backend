-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "BookingPaymentStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'REFUNDED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AlterTable
-- The coupon a booking was priced with, kept so the price can be explained
-- later without re-deriving it.
ALTER TABLE "service_bookings" ADD COLUMN IF NOT EXISTS "couponCode" TEXT;
ALTER TABLE "service_bookings" ADD COLUMN IF NOT EXISTS "discountAmount" DECIMAL(10,2) NOT NULL DEFAULT 0.00;

-- CreateTable
-- One share of a booking's price, paid by one method. A booking settled partly
-- from the wallet and partly in cash has one row per method.
CREATE TABLE IF NOT EXISTS "booking_payment_splits" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "status" "BookingPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "reference" TEXT,
    "settledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "booking_payment_splits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "booking_payment_splits_bookingId_idx" ON "booking_payment_splits"("bookingId");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "booking_payment_splits" ADD CONSTRAINT "booking_payment_splits_bookingId_fkey"
    FOREIGN KEY ("bookingId") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
