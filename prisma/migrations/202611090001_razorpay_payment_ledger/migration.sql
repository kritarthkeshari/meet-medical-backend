-- Additive only: three new tables. No existing row is read or changed, and no
-- money moves when this runs.
CREATE TABLE "razorpay_payments" (
    "id" TEXT NOT NULL,
    "gatewayMode" TEXT NOT NULL DEFAULT 'test',
    "orderId" TEXT,
    "amountPaise" INTEGER NOT NULL,
    "amountRefundedPaise" INTEGER NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "status" TEXT NOT NULL,
    "refundStatus" TEXT,
    "method" TEXT,
    "email" TEXT,
    "contact" TEXT,
    "description" TEXT,
    "errorCode" TEXT,
    "errorDescription" TEXT,
    "notes" JSONB,
    "gatewayCreatedAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'SYNC',
    "lastSyncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "purpose" TEXT NOT NULL DEFAULT 'UNKNOWN',
    "service" TEXT NOT NULL DEFAULT 'UNKNOWN',
    "bookingId" TEXT,
    "bookingType" TEXT,
    "bookingNumber" INTEGER,
    "bookingStatus" TEXT,
    "linkSettled" BOOLEAN NOT NULL DEFAULT false,
    "userId" TEXT,
    "patientName" TEXT,
    "patientPhone" TEXT,
    "linkMatchedBy" TEXT,
    "flag" TEXT,
    "flagDetail" TEXT,
    "flaggedSince" TIMESTAMP(3),
    "needsAttention" BOOLEAN NOT NULL DEFAULT false,
    "reviewedFlag" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewedByUserId" TEXT,
    "reviewedByName" TEXT,
    "reviewNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "razorpay_payments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "razorpay_refunds" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "gatewayRefundId" TEXT,
    "bookingRefundId" TEXT,
    "amountPaise" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "source" TEXT NOT NULL DEFAULT 'ADMIN',
    "ruleKey" TEXT,
    "requestedByUserId" TEXT,
    "requestedByName" TEXT,
    "reason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3),
    "leaseToken" TEXT,
    "lastError" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "razorpay_refunds_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "razorpay_payment_actions" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT,
    "refundId" TEXT,
    "action" TEXT NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorUserId" TEXT,
    "actorName" TEXT,
    "reason" TEXT,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "razorpay_payment_actions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "razorpay_payments_gatewayCreatedAt_idx" ON "razorpay_payments"("gatewayCreatedAt");
CREATE INDEX "razorpay_payments_status_idx" ON "razorpay_payments"("status");
CREATE INDEX "razorpay_payments_orderId_idx" ON "razorpay_payments"("orderId");
CREATE INDEX "razorpay_payments_bookingId_idx" ON "razorpay_payments"("bookingId");
CREATE INDEX "razorpay_payments_needsAttention_flag_idx" ON "razorpay_payments"("needsAttention", "flag");
CREATE INDEX "razorpay_payments_service_idx" ON "razorpay_payments"("service");

CREATE UNIQUE INDEX "razorpay_refunds_idempotencyKey_key" ON "razorpay_refunds"("idempotencyKey");
CREATE UNIQUE INDEX "razorpay_refunds_gatewayRefundId_key" ON "razorpay_refunds"("gatewayRefundId");
CREATE UNIQUE INDEX "razorpay_refunds_bookingRefundId_key" ON "razorpay_refunds"("bookingRefundId");
CREATE INDEX "razorpay_refunds_paymentId_idx" ON "razorpay_refunds"("paymentId");
CREATE INDEX "razorpay_refunds_status_nextAttemptAt_idx" ON "razorpay_refunds"("status", "nextAttemptAt");
CREATE INDEX "razorpay_refunds_createdAt_idx" ON "razorpay_refunds"("createdAt");

CREATE INDEX "razorpay_payment_actions_paymentId_createdAt_idx" ON "razorpay_payment_actions"("paymentId", "createdAt");
CREATE INDEX "razorpay_payment_actions_action_createdAt_idx" ON "razorpay_payment_actions"("action", "createdAt");

ALTER TABLE "razorpay_refunds" ADD CONSTRAINT "razorpay_refunds_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "razorpay_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
