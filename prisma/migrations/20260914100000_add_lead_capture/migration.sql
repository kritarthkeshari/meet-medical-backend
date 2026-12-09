-- CreateEnum
CREATE TYPE "LeadTrigger" AS ENUM ('CHECKOUT_ABANDONED', 'BOOKING_FAILED', 'BOOKING_CANCELLED', 'SIGNUP_NO_BOOKING', 'MANUAL');

-- CreateEnum
CREATE TYPE "LeadTemperature" AS ENUM ('HOT', 'WARM', 'COLD');

-- CreateEnum
CREATE TYPE "LeadActivityType" AS ENUM ('CREATED', 'MERGED', 'CALL', 'WHATSAPP', 'SMS', 'EMAIL', 'NOTE', 'STATUS', 'ASSIGNED', 'FOLLOW_UP', 'CONVERTED', 'SYSTEM');

-- CreateEnum
CREATE TYPE "LeadCallOutcome" AS ENUM ('CONNECTED', 'NO_ANSWER', 'BUSY', 'SWITCHED_OFF', 'CALLBACK_REQUESTED', 'NOT_INTERESTED', 'WRONG_NUMBER');

-- CreateEnum
CREATE TYPE "CheckoutIntentStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'ABANDONED', 'DISMISSED');

-- AlterEnum
ALTER TYPE "AdminNotificationCategory" ADD VALUE 'LEAD';

-- AlterTable
ALTER TABLE "crm_leads" ADD COLUMN     "address" TEXT,
ADD COLUMN     "assignedAt" TIMESTAMP(3),
ADD COLUMN     "assignedToId" TEXT,
ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "city" TEXT,
ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "contactAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "convertedAt" TIMESTAMP(3),
ADD COLUMN     "convertedBookingId" TEXT,
ADD COLUMN     "convertedValue" DECIMAL(10,2),
ADD COLUMN     "details" JSONB,
ADD COLUMN     "email" TEXT,
ADD COLUMN     "estimatedValue" DECIMAL(10,2),
ADD COLUMN     "failureKind" TEXT,
ADD COLUMN     "failureReason" TEXT,
ADD COLUMN     "firstContactDueAt" TIMESTAMP(3),
ADD COLUMN     "firstContactedAt" TIMESTAMP(3),
ADD COLUMN     "lastContactedAt" TIMESTAMP(3),
ADD COLUMN     "lastStep" TEXT,
ADD COLUMN     "lat" DOUBLE PRECISION,
ADD COLUMN     "lng" DOUBLE PRECISION,
ADD COLUMN     "lostReason" TEXT,
ADD COLUMN     "nextFollowUpAt" TIMESTAMP(3),
ADD COLUMN     "openKey" TEXT,
ADD COLUMN     "scheduledFor" TIMESTAMP(3),
ADD COLUMN     "score" INTEGER NOT NULL DEFAULT 50,
ADD COLUMN     "serviceLabel" TEXT,
ADD COLUMN     "serviceType" "ServiceType",
ADD COLUMN     "slaNotifiedAt" TIMESTAMP(3),
ADD COLUMN     "sourceBookingId" TEXT,
ADD COLUMN     "stepCount" INTEGER,
ADD COLUMN     "stepIndex" INTEGER,
ADD COLUMN     "temperature" "LeadTemperature" NOT NULL DEFAULT 'WARM',
ADD COLUMN     "trigger" "LeadTrigger" NOT NULL DEFAULT 'MANUAL',
ADD COLUMN     "userId" TEXT;

-- CreateTable
CREATE TABLE "crm_lead_activities" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "type" "LeadActivityType" NOT NULL,
    "outcome" "LeadCallOutcome",
    "note" TEXT,
    "actorId" TEXT,
    "meta" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "crm_lead_activities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "checkout_intents" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionKey" TEXT NOT NULL,
    "serviceType" "ServiceType" NOT NULL,
    "serviceLabel" TEXT,
    "flow" TEXT,
    "step" TEXT,
    "stepIndex" INTEGER,
    "stepCount" INTEGER,
    "amount" DECIMAL(10,2),
    "scheduledFor" TIMESTAMP(3),
    "city" TEXT,
    "address" TEXT,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "details" JSONB,
    "failureReason" TEXT,
    "failureKind" TEXT,
    "failedAt" TIMESTAMP(3),
    "status" "CheckoutIntentStatus" NOT NULL DEFAULT 'ACTIVE',
    "bookingId" TEXT,
    "leadId" TEXT,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "checkout_intents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lead_settings" (
    "id" TEXT NOT NULL DEFAULT '1',
    "captureAbandoned" BOOLEAN NOT NULL DEFAULT true,
    "abandonAfterMinutes" INTEGER NOT NULL DEFAULT 30,
    "captureFailed" BOOLEAN NOT NULL DEFAULT true,
    "failedAfterMinutes" INTEGER NOT NULL DEFAULT 10,
    "captureCancelled" BOOLEAN NOT NULL DEFAULT true,
    "captureSignups" BOOLEAN NOT NULL DEFAULT true,
    "signupNoBookingHours" INTEGER NOT NULL DEFAULT 24,
    "signupLookbackDays" INTEGER NOT NULL DEFAULT 7,
    "reopenWithinDays" INTEGER NOT NULL DEFAULT 14,
    "autoAssign" BOOLEAN NOT NULL DEFAULT true,
    "assignStrategy" TEXT NOT NULL DEFAULT 'ROUND_ROBIN',
    "onlyOnlineAgents" BOOLEAN NOT NULL DEFAULT false,
    "maxOpenLeadsPerAgent" INTEGER NOT NULL DEFAULT 60,
    "firstContactMinutes" INTEGER NOT NULL DEFAULT 30,
    "hotFirstContactMinutes" INTEGER NOT NULL DEFAULT 10,
    "maxContactAttempts" INTEGER NOT NULL DEFAULT 5,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lead_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "crm_lead_activities_leadId_createdAt_idx" ON "crm_lead_activities"("leadId", "createdAt");

-- CreateIndex
CREATE INDEX "checkout_intents_status_lastSeenAt_idx" ON "checkout_intents"("status", "lastSeenAt");

-- CreateIndex
CREATE INDEX "checkout_intents_userId_serviceType_status_idx" ON "checkout_intents"("userId", "serviceType", "status");

-- CreateIndex
CREATE UNIQUE INDEX "checkout_intents_userId_sessionKey_key" ON "checkout_intents"("userId", "sessionKey");

-- CreateIndex
CREATE UNIQUE INDEX "crm_leads_openKey_key" ON "crm_leads"("openKey");

-- CreateIndex
CREATE INDEX "crm_leads_status_createdAt_idx" ON "crm_leads"("status", "createdAt");

-- CreateIndex
CREATE INDEX "crm_leads_assignedToId_status_idx" ON "crm_leads"("assignedToId", "status");

-- CreateIndex
CREATE INDEX "crm_leads_userId_idx" ON "crm_leads"("userId");

-- CreateIndex
CREATE INDEX "crm_leads_nextFollowUpAt_idx" ON "crm_leads"("nextFollowUpAt");

-- AddForeignKey
ALTER TABLE "crm_leads" ADD CONSTRAINT "crm_leads_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crm_leads" ADD CONSTRAINT "crm_leads_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crm_lead_activities" ADD CONSTRAINT "crm_lead_activities_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "crm_leads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crm_lead_activities" ADD CONSTRAINT "crm_lead_activities_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checkout_intents" ADD CONSTRAINT "checkout_intents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checkout_intents" ADD CONSTRAINT "checkout_intents_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "crm_leads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

