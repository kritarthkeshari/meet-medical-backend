-- Historical vendor orders never stored confirmation. Keep their history unknown
-- so migration cannot accidentally charge an already-paid patient a second time.
ALTER TABLE "pharmacy_orders" ADD COLUMN "paymentMethod" "PaymentMethod", ADD COLUMN "paymentStatus" "PaymentStatus", ADD COLUMN "isPaid" BOOLEAN;
ALTER TABLE "lab_test_bookings" ADD COLUMN "paymentMethod" "PaymentMethod", ADD COLUMN "paymentStatus" "PaymentStatus", ADD COLUMN "isPaid" BOOLEAN;
CREATE TABLE "provider_collections" (
  "id" TEXT NOT NULL, "bookingId" TEXT NOT NULL, "domain" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL, "ownerId" TEXT NOT NULL, "ownerType" TEXT NOT NULL,
  "items" JSONB NOT NULL, "itemsHash" TEXT NOT NULL,
  "baseDue" DECIMAL(10,2) NOT NULL, "extraAmount" DECIMAL(10,2) NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDING',
  "method" TEXT, "qrId" TEXT, "qrImageUrl" TEXT, "qrExpiresAt" TIMESTAMP(3),
  "paymentId" TEXT, "settledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "provider_collections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "provider_collections_amount_check" CHECK ("amount" >= 0 AND "baseDue" >= 0 AND "extraAmount" >= 0 AND "amount" = "baseDue" + "extraAmount"),
  CONSTRAINT "provider_collections_status_check" CHECK ("status" IN ('PENDING', 'PAID'))
);
CREATE UNIQUE INDEX "provider_collections_domain_bookingId_key" ON "provider_collections"("domain", "bookingId");
CREATE UNIQUE INDEX "provider_collections_bookingId_key" ON "provider_collections"("bookingId");
CREATE UNIQUE INDEX "provider_collections_qrId_key" ON "provider_collections"("qrId");
CREATE UNIQUE INDEX "provider_collections_paymentId_key" ON "provider_collections"("paymentId");
CREATE INDEX "provider_collections_ownerUserId_createdAt_idx" ON "provider_collections"("ownerUserId", "createdAt");
