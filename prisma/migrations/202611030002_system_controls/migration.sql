-- CreateEnum
CREATE TYPE "SystemNoticeSeverity" AS ENUM ('INFO', 'WARNING', 'CRITICAL');

-- CreateEnum
CREATE TYPE "SystemNoticeAudience" AS ENUM ('ALL', 'PATIENT', 'PROVIDER');

-- CreateEnum
CREATE TYPE "PlatformFeeType" AS ENUM ('FLAT', 'PERCENT');

-- CreateTable
CREATE TABLE "system_notices" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "severity" "SystemNoticeSeverity" NOT NULL DEFAULT 'INFO',
    "audience" "SystemNoticeAudience" NOT NULL DEFAULT 'ALL',
    "dismissible" BOOLEAN NOT NULL DEFAULT true,
    "linkUrl" TEXT,
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "system_notices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_fees" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "chargeType" "PlatformFeeType" NOT NULL DEFAULT 'FLAT',
    "value" DECIMAL(10,2) NOT NULL,
    "serviceTypes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "freeAbove" DECIMAL(10,2),
    "maxAmount" DECIMAL(10,2),
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_fees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_fees" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "feeId" TEXT,
    "label" TEXT NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "booking_fees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_control_audits" (
    "id" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "actorName" TEXT,
    "action" TEXT NOT NULL,
    "target" TEXT,
    "reason" TEXT,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_control_audits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "system_notices_isActive_audience_idx" ON "system_notices"("isActive", "audience");

-- CreateIndex
CREATE INDEX "platform_fees_isActive_idx" ON "platform_fees"("isActive");

-- CreateIndex
CREATE INDEX "booking_fees_bookingId_idx" ON "booking_fees"("bookingId");

-- CreateIndex
CREATE INDEX "system_control_audits_createdAt_idx" ON "system_control_audits"("createdAt");
