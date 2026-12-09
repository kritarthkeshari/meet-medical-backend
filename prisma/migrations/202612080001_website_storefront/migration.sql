-- CreateEnum
CREATE TYPE "MembershipBillingCycle" AS ENUM ('MONTHLY', 'QUARTERLY', 'YEARLY', 'ONE_TIME');

-- CreateEnum
CREATE TYPE "MembershipEnquiryStatus" AS ENUM ('NEW', 'CONTACTED', 'CONVERTED', 'CLOSED');

-- CreateEnum
CREATE TYPE "MembershipStatus" AS ENUM ('PENDING_PAYMENT', 'ACTIVE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LabOrderStatus" AS ENUM ('PENDING', 'PHLEBOTOMIST_ASSIGNED', 'SAMPLE_COLLECTED', 'PROCESSING', 'REPORT_READY', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LabCollectionMode" AS ENUM ('HOME', 'LAB_VISIT');

-- CreateEnum
CREATE TYPE "OfferScope" AS ENUM ('ALL', 'BLOOD_TESTS', 'MEMBERSHIPS', 'HOME_SERVICES');

-- CreateEnum
CREATE TYPE "HomeServiceRequestStatus" AS ENUM ('PENDING', 'CONFIRMED', 'ASSIGNED', 'COMPLETED', 'CANCELLED');

-- AlterTable
ALTER TABLE "lab_tests" ADD COLUMN     "fastingHours" INTEGER,
ADD COLUMN     "fastingRequired" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "isPanel" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "parameters" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "testCode" TEXT;

-- CreateTable
CREATE TABLE "membership_packages" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" TEXT,
    "price" DECIMAL(10,2) NOT NULL,
    "originalPrice" DECIMAL(10,2),
    "billingCycle" "MembershipBillingCycle" NOT NULL DEFAULT 'YEARLY',
    "features" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isPopular" BOOLEAN NOT NULL DEFAULT false,
    "badgeText" TEXT,
    "paymentEnabled" BOOLEAN NOT NULL DEFAULT true,
    "enquiryEnabled" BOOLEAN NOT NULL DEFAULT true,
    "displayOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "membership_packages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_enquiries" (
    "id" TEXT NOT NULL,
    "packageId" TEXT,
    "packageTitle" TEXT NOT NULL,
    "userId" TEXT,
    "fullName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "callbackTime" TEXT,
    "notes" TEXT,
    "status" "MembershipEnquiryStatus" NOT NULL DEFAULT 'NEW',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "membership_enquiries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_subscriptions" (
    "id" TEXT NOT NULL,
    "packageId" TEXT,
    "packageTitle" TEXT NOT NULL,
    "billingCycle" "MembershipBillingCycle" NOT NULL,
    "userId" TEXT,
    "customerName" TEXT NOT NULL,
    "customerPhone" TEXT,
    "customerEmail" TEXT,
    "price" DECIMAL(10,2) NOT NULL,
    "discount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "amount" DECIMAL(10,2) NOT NULL,
    "promoCode" TEXT,
    "status" "MembershipStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "razorpayOrderId" TEXT,
    "razorpayPaymentId" TEXT,
    "startDate" TIMESTAMP(3),
    "endDate" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "membership_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_orders" (
    "id" TEXT NOT NULL,
    "orderNumber" SERIAL NOT NULL,
    "userId" TEXT,
    "patientName" TEXT NOT NULL,
    "patientAge" INTEGER NOT NULL,
    "patientGender" TEXT NOT NULL,
    "patientPhone" TEXT NOT NULL,
    "collectionMode" "LabCollectionMode" NOT NULL,
    "address" TEXT,
    "scheduledDate" DATE NOT NULL,
    "timeSlot" TEXT NOT NULL,
    "notes" TEXT,
    "subtotal" DECIMAL(10,2) NOT NULL,
    "discount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(10,2) NOT NULL,
    "promoCode" TEXT,
    "isPaid" BOOLEAN NOT NULL DEFAULT false,
    "status" "LabOrderStatus" NOT NULL DEFAULT 'PENDING',
    "phlebotomist" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lab_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_order_items" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "testId" TEXT,
    "testName" TEXT NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,

    CONSTRAINT "lab_order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_order_reports" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "url" TEXT,
    "fileKey" TEXT,
    "content" BYTEA,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_order_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "offers" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "bannerImage" TEXT,
    "promoCode" TEXT,
    "discountType" "CouponDiscountType" NOT NULL DEFAULT 'PERCENTAGE',
    "discountValue" DECIMAL(10,2) NOT NULL,
    "applicableOn" "OfferScope" NOT NULL DEFAULT 'ALL',
    "validFrom" TIMESTAMP(3) NOT NULL,
    "validUntil" TIMESTAMP(3) NOT NULL,
    "terms" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "home_services" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "shortDescription" TEXT NOT NULL,
    "fullDescription" TEXT,
    "image" TEXT,
    "startingPrice" DECIMAL(10,2) NOT NULL,
    "pricingUnit" TEXT NOT NULL DEFAULT 'per visit',
    "keyBenefits" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "availabilityHours" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "displayOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "home_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "home_service_requests" (
    "id" TEXT NOT NULL,
    "requestNumber" SERIAL NOT NULL,
    "serviceId" TEXT,
    "serviceName" TEXT NOT NULL,
    "userId" TEXT,
    "patientName" TEXT NOT NULL,
    "patientAge" INTEGER NOT NULL,
    "patientGender" TEXT NOT NULL,
    "patientPhone" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "scheduledDate" DATE NOT NULL,
    "timeSlot" TEXT NOT NULL,
    "medicalNotes" TEXT,
    "startingPrice" DECIMAL(10,2) NOT NULL,
    "pricingUnit" TEXT NOT NULL,
    "discount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "promoCode" TEXT,
    "assignedTo" TEXT,
    "status" "HomeServiceRequestStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "home_service_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "membership_packages_isActive_displayOrder_idx" ON "membership_packages"("isActive", "displayOrder");

-- CreateIndex
CREATE INDEX "membership_enquiries_status_createdAt_idx" ON "membership_enquiries"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "membership_subscriptions_razorpayOrderId_key" ON "membership_subscriptions"("razorpayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "membership_subscriptions_razorpayPaymentId_key" ON "membership_subscriptions"("razorpayPaymentId");

-- CreateIndex
CREATE INDEX "membership_subscriptions_userId_createdAt_idx" ON "membership_subscriptions"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "membership_subscriptions_status_createdAt_idx" ON "membership_subscriptions"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "lab_orders_orderNumber_key" ON "lab_orders"("orderNumber");

-- CreateIndex
CREATE INDEX "lab_orders_userId_createdAt_idx" ON "lab_orders"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "lab_orders_status_scheduledDate_idx" ON "lab_orders"("status", "scheduledDate");

-- CreateIndex
CREATE INDEX "lab_order_items_orderId_idx" ON "lab_order_items"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "lab_order_reports_orderId_key" ON "lab_order_reports"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "offers_promoCode_key" ON "offers"("promoCode");

-- CreateIndex
CREATE INDEX "offers_isActive_validUntil_idx" ON "offers"("isActive", "validUntil");

-- CreateIndex
CREATE UNIQUE INDEX "home_services_slug_key" ON "home_services"("slug");

-- CreateIndex
CREATE INDEX "home_services_isActive_displayOrder_idx" ON "home_services"("isActive", "displayOrder");

-- CreateIndex
CREATE UNIQUE INDEX "home_service_requests_requestNumber_key" ON "home_service_requests"("requestNumber");

-- CreateIndex
CREATE INDEX "home_service_requests_userId_createdAt_idx" ON "home_service_requests"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "home_service_requests_status_scheduledDate_idx" ON "home_service_requests"("status", "scheduledDate");

-- CreateIndex
CREATE UNIQUE INDEX "lab_tests_testCode_key" ON "lab_tests"("testCode");

-- AddForeignKey
ALTER TABLE "membership_enquiries" ADD CONSTRAINT "membership_enquiries_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "membership_packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_enquiries" ADD CONSTRAINT "membership_enquiries_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_subscriptions" ADD CONSTRAINT "membership_subscriptions_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "membership_packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_subscriptions" ADD CONSTRAINT "membership_subscriptions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_orders" ADD CONSTRAINT "lab_orders_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_order_items" ADD CONSTRAINT "lab_order_items_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "lab_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_order_items" ADD CONSTRAINT "lab_order_items_testId_fkey" FOREIGN KEY ("testId") REFERENCES "lab_tests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_order_reports" ADD CONSTRAINT "lab_order_reports_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "lab_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "home_service_requests" ADD CONSTRAINT "home_service_requests_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "home_services"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "home_service_requests" ADD CONSTRAINT "home_service_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Existing tests describe fasting only as text; fill in the structured fields.
UPDATE "lab_tests"
SET "fastingRequired" = true, "fastingHours" = substring("fasting" from '\d+')::int
WHERE "fasting" ILIKE '%fast%' AND "fasting" !~* '^\s*(no|non|not)\y';
