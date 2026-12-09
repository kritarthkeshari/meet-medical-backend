BEGIN;
CREATE TABLE "booking_refunds" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "key" TEXT NOT NULL,
  "bookingId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "splitId" TEXT,
  "method" "PaymentMethod" NOT NULL,
  "amountPaise" INTEGER NOT NULL CHECK ("amountPaise" > 0),
  "paymentId" TEXT,
  "orderId" TEXT,
  "gatewayRefundId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'QUEUED' CHECK ("status" IN ('QUEUED','RETRY','SUBMITTED','PROCESSED','REVIEW')),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "leaseUntil" TIMESTAMP(3),
  "leaseToken" TEXT,
  "lastError" TEXT,
  "reason" TEXT,
  "processedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "booking_refunds_key_key" ON "booking_refunds"("key");
CREATE UNIQUE INDEX "booking_refunds_gatewayRefundId_key" ON "booking_refunds"("gatewayRefundId");
CREATE INDEX "booking_refunds_status_nextAttemptAt_idx" ON "booking_refunds"("status", "nextAttemptAt");
CREATE INDEX "booking_refunds_bookingId_idx" ON "booking_refunds"("bookingId");
COMMIT;
