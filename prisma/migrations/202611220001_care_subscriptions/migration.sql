-- Care subscriptions: admin-built plans (monthly / yearly prices, monthly
-- benefits, member cap), offers, patient subscriptions with members, contacts,
-- assigned providers, monthly entitlements, OTP-verified visits, reports and a
-- timeline. Additive only, and safe to run twice (the production DB was built
-- with `db push`, so apply by hand with `prisma db execute`).

-- CreateEnum
DO $$ BEGIN CREATE TYPE "SubscriptionBillingCycle" AS ENUM ('MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'YEARLY'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN CREATE TYPE "SubscriptionBenefitType" AS ENUM ('DOCTOR_VISIT', 'NURSING_VISIT', 'CARE_MANAGER_VISIT', 'CARE_MANAGER_CALL', 'PHYSIO_SESSION', 'CARETAKER_VISIT', 'LAB_TEST', 'HOSPITAL_APPOINTMENT', 'HOUSEHOLD_ASSISTANCE', 'HEALTH_MONITORING', 'MEDICINE_MANAGEMENT', 'FAMILY_UPDATES', 'HEALTH_REPORT', 'CUSTOM'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN CREATE TYPE "PatientSubscriptionStatus" AS ENUM ('PENDING_PAYMENT', 'ACTIVE', 'PAUSED', 'EXPIRED', 'CANCELLED', 'ABANDONED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN CREATE TYPE "SubscriptionSource" AS ENUM ('SELF', 'ADMIN_ASSIGNED', 'RENEWAL', 'UPGRADE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN CREATE TYPE "SubscriptionPaymentStatus" AS ENUM ('PENDING', 'PAID', 'OFFLINE_PAID', 'WAIVED', 'FAILED', 'REFUNDED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN CREATE TYPE "SubscriptionProviderRole" AS ENUM ('DOCTOR', 'NURSE', 'CARE_MANAGER', 'PHYSIOTHERAPIST', 'CARETAKER', 'LAB_TECHNICIAN'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN CREATE TYPE "SubscriptionVisitStatus" AS ENUM ('REQUESTED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'MISSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN CREATE TYPE "SubscriptionReportType" AS ENUM ('VISIT_REPORT', 'LAB_REPORT', 'PRESCRIPTION', 'VITALS', 'MONTHLY_SUMMARY', 'OTHER'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN CREATE TYPE "SubscriptionOfferType" AS ENUM ('PERCENTAGE', 'FLAT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_plans" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'ELDERLY_CARE',
    "tagline" TEXT,
    "description" TEXT,
    "badge" TEXT,
    "theme" TEXT NOT NULL DEFAULT 'teal',
    "iconKey" TEXT,
    "imageUrl" TEXT,
    "maxMembers" INTEGER NOT NULL DEFAULT 1,
    "gstPercent" DECIMAL(5,2) NOT NULL DEFAULT 18,
    "highlights" JSONB NOT NULL DEFAULT '[]',
    "exclusions" JSONB NOT NULL DEFAULT '[]',
    "terms" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isPublic" BOOLEAN NOT NULL DEFAULT true,
    "isFeatured" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_plan_prices" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "billingCycle" "SubscriptionBillingCycle" NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,
    "strikePrice" DECIMAL(10,2),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_plan_prices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_plan_benefits" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "type" "SubscriptionBenefitType" NOT NULL,
    "label" TEXT NOT NULL,
    "description" TEXT,
    "quantityPerMonth" INTEGER,
    "frequencyLabel" TEXT,
    "perMember" BOOLEAN NOT NULL DEFAULT false,
    "requiresVisit" BOOLEAN NOT NULL DEFAULT true,
    "providerRole" "SubscriptionProviderRole",
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_plan_benefits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_offers" (
    "id" TEXT NOT NULL,
    "code" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "discountType" "SubscriptionOfferType" NOT NULL DEFAULT 'PERCENTAGE',
    "value" DECIMAL(10,2) NOT NULL,
    "maxDiscount" DECIMAL(10,2),
    "planIds" JSONB NOT NULL DEFAULT '[]',
    "billingCycles" JSONB NOT NULL DEFAULT '[]',
    "validFrom" TIMESTAMP(3),
    "validTo" TIMESTAMP(3),
    "usageLimit" INTEGER,
    "perUserLimit" INTEGER DEFAULT 1,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "firstTimeOnly" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "patient_subscriptions" (
    "id" TEXT NOT NULL,
    "subscriptionNumber" SERIAL NOT NULL,
    "patientId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "planSnapshot" JSONB NOT NULL,
    "billingCycle" "SubscriptionBillingCycle" NOT NULL,
    "status" "PatientSubscriptionStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "source" "SubscriptionSource" NOT NULL DEFAULT 'SELF',
    "maxMembers" INTEGER NOT NULL DEFAULT 1,
    "startDate" TIMESTAMP(3),
    "endDate" TIMESTAMP(3),
    "autoRenew" BOOLEAN NOT NULL DEFAULT false,
    "basePrice" DECIMAL(10,2) NOT NULL,
    "discount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "gstAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "totalAmount" DECIMAL(10,2) NOT NULL,
    "offerId" TEXT,
    "offerCode" TEXT,
    "paymentStatus" "SubscriptionPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "paymentMethod" TEXT,
    "paymentReference" TEXT,
    "razorpayOrderId" TEXT,
    "razorpayPaymentId" TEXT,
    "paidAt" TIMESTAMP(3),
    "assignedByUserId" TEXT,
    "adminNotes" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "renewedFromId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "patient_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_members" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "relation" TEXT NOT NULL DEFAULT 'Self',
    "gender" TEXT,
    "dob" TIMESTAMP(3),
    "age" INTEGER,
    "phone" TEXT,
    "photoUrl" TEXT,
    "address" TEXT,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "bloodGroup" TEXT,
    "conditions" JSONB NOT NULL DEFAULT '[]',
    "medications" JSONB NOT NULL DEFAULT '[]',
    "allergies" TEXT,
    "notes" TEXT,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_contacts" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "relation" TEXT,
    "phone" TEXT NOT NULL,
    "isEmergency" BOOLEAN NOT NULL DEFAULT false,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "notifyCareUpdates" BOOLEAN NOT NULL DEFAULT true,
    "notifyReports" BOOLEAN NOT NULL DEFAULT true,
    "notifyPayments" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_provider_assignments" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "role" "SubscriptionProviderRole" NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "assignedByUserId" TEXT,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "subscription_provider_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_entitlements" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "benefitId" TEXT,
    "type" "SubscriptionBenefitType" NOT NULL,
    "label" TEXT NOT NULL,
    "memberKey" TEXT NOT NULL DEFAULT 'ALL',
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "total" INTEGER,
    "reserved" INTEGER NOT NULL DEFAULT 0,
    "used" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_entitlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_visits" (
    "id" TEXT NOT NULL,
    "visitNumber" SERIAL NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "entitlementId" TEXT,
    "type" "SubscriptionBenefitType" NOT NULL,
    "label" TEXT NOT NULL,
    "staffId" TEXT,
    "status" "SubscriptionVisitStatus" NOT NULL DEFAULT 'REQUESTED',
    "scheduledAt" TIMESTAMP(3) NOT NULL,
    "timeSlot" TEXT,
    "patientNotes" TEXT,
    "details" JSONB,
    "startOtp" TEXT NOT NULL,
    "completionOtp" TEXT NOT NULL,
    "otpAttempts" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "providerNotes" TEXT,
    "vitals" JSONB,
    "cancelReason" TEXT,
    "cancelledBy" TEXT,
    "requestedBy" TEXT NOT NULL DEFAULT 'PATIENT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_visits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_reports" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "visitId" TEXT,
    "staffId" TEXT,
    "uploadedByUserId" TEXT NOT NULL,
    "uploadedByRole" TEXT NOT NULL,
    "type" "SubscriptionReportType" NOT NULL DEFAULT 'VISIT_REPORT',
    "title" TEXT NOT NULL,
    "summary" TEXT,
    "vitals" JSONB,
    "recommendations" JSONB NOT NULL DEFAULT '[]',
    "fileUrl" TEXT,
    "fileName" TEXT,
    "isVisibleToFamily" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "subscription_events" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "actorRole" TEXT,
    "actorId" TEXT,
    "meta" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_plans_code_key" ON "subscription_plans"("code");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "subscription_plans_isActive_isPublic_sortOrder_idx" ON "subscription_plans"("isActive", "isPublic", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_plan_prices_planId_billingCycle_key" ON "subscription_plan_prices"("planId", "billingCycle");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "subscription_plan_benefits_planId_idx" ON "subscription_plan_benefits"("planId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_offers_code_key" ON "subscription_offers"("code");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "patient_subscriptions_subscriptionNumber_key" ON "patient_subscriptions"("subscriptionNumber");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "patient_subscriptions_razorpayOrderId_key" ON "patient_subscriptions"("razorpayOrderId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "patient_subscriptions_patientId_status_idx" ON "patient_subscriptions"("patientId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "patient_subscriptions_status_endDate_idx" ON "patient_subscriptions"("status", "endDate");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "subscription_members_subscriptionId_idx" ON "subscription_members"("subscriptionId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "subscription_contacts_subscriptionId_idx" ON "subscription_contacts"("subscriptionId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "subscription_provider_assignments_staffId_isActive_idx" ON "subscription_provider_assignments"("staffId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_provider_assignments_subscriptionId_staffId_ro_key" ON "subscription_provider_assignments"("subscriptionId", "staffId", "role");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "subscription_entitlements_subscriptionId_periodStart_idx" ON "subscription_entitlements"("subscriptionId", "periodStart");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_entitlements_subscriptionId_type_label_memberK_key" ON "subscription_entitlements"("subscriptionId", "type", "label", "memberKey", "periodStart");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_visits_visitNumber_key" ON "subscription_visits"("visitNumber");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "subscription_visits_subscriptionId_scheduledAt_idx" ON "subscription_visits"("subscriptionId", "scheduledAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "subscription_visits_staffId_status_idx" ON "subscription_visits"("staffId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "subscription_reports_subscriptionId_memberId_idx" ON "subscription_reports"("subscriptionId", "memberId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "subscription_events_subscriptionId_createdAt_idx" ON "subscription_events"("subscriptionId", "createdAt");

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_plan_prices" ADD CONSTRAINT "subscription_plan_prices_planId_fkey" FOREIGN KEY ("planId") REFERENCES "subscription_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_plan_benefits" ADD CONSTRAINT "subscription_plan_benefits_planId_fkey" FOREIGN KEY ("planId") REFERENCES "subscription_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "patient_subscriptions" ADD CONSTRAINT "patient_subscriptions_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "patient_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "patient_subscriptions" ADD CONSTRAINT "patient_subscriptions_planId_fkey" FOREIGN KEY ("planId") REFERENCES "subscription_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "patient_subscriptions" ADD CONSTRAINT "patient_subscriptions_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "subscription_offers"("id") ON DELETE SET NULL ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_members" ADD CONSTRAINT "subscription_members_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "patient_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_contacts" ADD CONSTRAINT "subscription_contacts_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "patient_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_provider_assignments" ADD CONSTRAINT "subscription_provider_assignments_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "patient_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_provider_assignments" ADD CONSTRAINT "subscription_provider_assignments_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "staff_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_entitlements" ADD CONSTRAINT "subscription_entitlements_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "patient_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_visits" ADD CONSTRAINT "subscription_visits_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "patient_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_visits" ADD CONSTRAINT "subscription_visits_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "subscription_members"("id") ON DELETE RESTRICT ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_visits" ADD CONSTRAINT "subscription_visits_entitlementId_fkey" FOREIGN KEY ("entitlementId") REFERENCES "subscription_entitlements"("id") ON DELETE SET NULL ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_visits" ADD CONSTRAINT "subscription_visits_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "staff_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_reports" ADD CONSTRAINT "subscription_reports_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "patient_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_reports" ADD CONSTRAINT "subscription_reports_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "subscription_members"("id") ON DELETE RESTRICT ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_reports" ADD CONSTRAINT "subscription_reports_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "subscription_visits"("id") ON DELETE SET NULL ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_reports" ADD CONSTRAINT "subscription_reports_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "staff_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN ALTER TABLE "subscription_events" ADD CONSTRAINT "subscription_events_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "patient_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

