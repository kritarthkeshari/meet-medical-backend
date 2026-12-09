-- ---------------------------------------------------------------------------
-- Bring the database at DATABASE_URL up to prisma/schema.prisma.
--
-- APPLIED 2026-09-07 against the host in DATABASE_URL. Kept as the record of
-- what was run. Re-running is safe only against a database that still needs it:
-- the CREATE TABLE statements are not IF NOT EXISTS.
--
-- WHY THIS EXISTS
--   `prisma migrate status` reports that NONE of the 10 migrations in
--   prisma/migrations has ever been applied to this database — it was built
--   with `db push` or by hand, so Prisma has no history to work from. That is
--   why `prisma migrate deploy` cannot be used: it would try to create objects
--   that already exist.
--
-- WHAT WAS REMOVED FROM THE GENERATED DIFF
--   Prisma wanted to DROP four columns from `staff_profiles` that are no longer
--   in the schema. Those clauses are commented out rather than executed, so
--   this file cannot destroy a column. (When it was actually run on
--   2026-09-07 the four columns were already absent from the target database,
--   and `staff_profiles` held zero rows either way.) The columns:
--     - staff_profiles.documentUrl
--     - staff_profiles.experienceYears
--     - staff_profiles.licenseNumber
--     - staff_profiles.specialization
--
-- NOTE ON ENUMS
--   `ALTER TYPE ... ADD VALUE` cannot run inside a transaction block on
--   PostgreSQL below 12. If your client wraps this file in a transaction, run
--   the ALTER TYPE statements on their own first.
-- ---------------------------------------------------------------------------

-- CreateEnum
CREATE TYPE "ConsultationType" AS ENUM ('VIDEO', 'HOME_VISIT');

-- CreateEnum
CREATE TYPE "BookingMode" AS ENUM ('SPECIALITY', 'SYMPTOMS', 'SPECIFIC');

-- CreateEnum
CREATE TYPE "SeverityLevel" AS ENUM ('LOW', 'MEDIUM', 'HIGH');

-- CreateEnum
CREATE TYPE "NursingRequestStatus" AS ENUM ('PENDING', 'NURSE_ASSIGNED', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AmbulanceVehicleType" AS ENUM ('BASIC', 'ADVANCED_LIFE_SUPPORT', 'ICU_ON_WHEELS');

-- CreateEnum
CREATE TYPE "AmbulanceStatus" AS ENUM ('REQUESTED', 'DISPATCHED', 'DRIVER_ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP', 'TRANSPORTING', 'ARRIVED_AT_DESTINATION', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CouponDiscountType" AS ENUM ('PERCENTAGE', 'FLAT');

-- CreateEnum
CREATE TYPE "LabSection" AS ENUM ('BY_PATIENT_PROFILE', 'BY_HEALTH_CONCERN', 'BROWSE_BY_ORGAN', 'FULL_BODY_CHECKUP');

-- CreateEnum
CREATE TYPE "BookingPaymentStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('ONLINE', 'COD', 'QR', 'WALLET');

-- CreateEnum
CREATE TYPE "RadiusRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "PageType" AS ENUM ('SERVICE_LOCATION', 'SERVICE', 'LOCATION', 'INFORMATIONAL', 'LANDING', 'CUSTOM');

-- CreateEnum
CREATE TYPE "PageStatus" AS ENUM ('DRAFT', 'PENDING_REVIEW', 'SCHEDULED', 'PUBLISHED', 'TRASHED');

-- CreateEnum
CREATE TYPE "PageVisibility" AS ENUM ('PUBLIC', 'PRIVATE', 'PASSWORD');

-- CreateEnum
CREATE TYPE "RobotsDirective" AS ENUM ('INDEX_FOLLOW', 'INDEX_NOFOLLOW', 'NOINDEX_FOLLOW', 'NOINDEX_NOFOLLOW');

-- CreateEnum
CREATE TYPE "ChangeFrequency" AS ENUM ('ALWAYS', 'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY', 'NEVER');

-- AlterEnum
ALTER TYPE "BookingStatus" ADD VALUE 'ARRIVED';

-- AlterEnum
ALTER TYPE "PatientWalletBucket" ADD VALUE 'CASH';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "StaffType" ADD VALUE 'LAB_TECHNICIAN';
ALTER TYPE "StaffType" ADD VALUE 'DELIVERY_PARTNER';
ALTER TYPE "StaffType" ADD VALUE 'PHARMACY_VENDOR';

-- DropForeignKey
ALTER TABLE "wallet_transactions" DROP CONSTRAINT "wallet_transactions_staffProfileId_fkey";

-- AlterTable
ALTER TABLE "equipment_rentals" ADD COLUMN     "addressLat" DOUBLE PRECISION,
ADD COLUMN     "addressLng" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "lab_test_bookings" ADD COLUMN     "addressLat" DOUBLE PRECISION,
ADD COLUMN     "addressLng" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "patient_wallet_transactions" ADD COLUMN     "gatewayOrderId" TEXT,
ADD COLUMN     "gatewayPaymentId" TEXT;

-- AlterTable
ALTER TABLE "patient_wallets" ADD COLUMN     "cashBalance" DECIMAL(10,2) NOT NULL DEFAULT 0.00;

-- AlterTable
ALTER TABLE "pharmacy_orders" ADD COLUMN     "addressLat" DOUBLE PRECISION,
ADD COLUMN     "addressLng" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "reviews" ADD COLUMN     "doctorBookingId" TEXT,
ADD COLUMN     "nursingRequestId" TEXT;

-- AlterTable
ALTER TABLE "service_bookings" ADD COLUMN     "completionOtp" TEXT,
ADD COLUMN     "couponCode" TEXT,
ADD COLUMN     "discountAmount" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
ADD COLUMN     "idempotencyKey" TEXT,
ADD COLUMN     "paymentMethod" "PaymentMethod" NOT NULL DEFAULT 'ONLINE',
ADD COLUMN     "prescriptionUrl" TEXT,
ADD COLUMN     "walletAmount" DECIMAL(10,2) NOT NULL DEFAULT 0.00;

-- AlterTable
-- The four DROP COLUMN clauses Prisma generated here are deliberately not run.
-- They would remove staff_profiles.documentUrl, .experienceYears,
-- .licenseNumber and .specialization, which may still hold data. Prisma
-- ignores columns that are not in the schema, so leaving them costs nothing.
ALTER TABLE "staff_profiles" ADD COLUMN     "addressLabel" TEXT,
ADD COLUMN     "addressText" TEXT,
ADD COLUMN     "allowResubmit" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "bankDetails" JSONB,
ADD COLUMN     "bio" TEXT,
ADD COLUMN     "dob" TIMESTAMP(3),
ADD COLUMN     "gender" TEXT,
ADD COLUMN     "profilePicUrl" TEXT,
ADD COLUMN     "radiusLockedByAdmin" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "radiusUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "registrationData" TEXT,
ADD COLUMN     "registrationReferenceNo" TEXT,
ADD COLUMN     "rejectionDate" TIMESTAMP(3),
ADD COLUMN     "rejectionReason" TEXT,
ADD COLUMN     "serviceRadiusKm" DOUBLE PRECISION NOT NULL DEFAULT 15;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "lastActiveAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "vendor_profiles" ADD COLUMN     "bankDetails" JSONB;

-- AlterTable
ALTER TABLE "wallet_transactions" ADD COLUMN     "doctorBookingId" TEXT,
ADD COLUMN     "labBookingId" TEXT,
ADD COLUMN     "nursingRequestId" TEXT,
ADD COLUMN     "pharmacyInventoryTxnId" TEXT,
ADD COLUMN     "pharmacyOrderId" TEXT,
ADD COLUMN     "vendorProfileId" TEXT,
ALTER COLUMN "staffProfileId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "specialities" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "iconUrl" TEXT,
    "heroImageUrl" TEXT,
    "aboutText" TEXT,
    "tagline" TEXT,
    "quickActions" JSONB,
    "treatments" JSONB,
    "benefits" JSONB,
    "whatsIncluded" JSONB,
    "whyChooseUs" JSONB,
    "howItWorks" JSONB,
    "faqs" JSONB,
    "testimonials" JSONB,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "specialities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "symptoms" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "iconUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "symptoms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctor_profiles" (
    "id" TEXT NOT NULL,
    "staffProfileId" TEXT NOT NULL,
    "specialityId" TEXT,
    "experienceYears" INTEGER,
    "consultationFee" INTEGER,
    "languages" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "qualifications" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "medicalCouncilRegNo" TEXT,
    "clinicName" TEXT,
    "consultationVideo" BOOLEAN NOT NULL DEFAULT true,
    "consultationHome" BOOLEAN NOT NULL DEFAULT true,
    "workingHoursStart" TEXT NOT NULL DEFAULT '09:00',
    "workingHoursEnd" TEXT NOT NULL DEFAULT '17:00',
    "slotDurationMinutes" INTEGER NOT NULL DEFAULT 30,

    CONSTRAINT "doctor_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctor_availabilities" (
    "id" TEXT NOT NULL,
    "doctorProfileId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "startTime" TEXT NOT NULL,
    "endTime" TEXT NOT NULL,
    "isAvailable" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "doctor_availabilities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ambulance_bookings" (
    "id" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "driverId" TEXT,
    "vehicleType" "AmbulanceVehicleType" NOT NULL DEFAULT 'BASIC',
    "status" "AmbulanceStatus" NOT NULL DEFAULT 'REQUESTED',
    "pickupLat" DOUBLE PRECISION NOT NULL,
    "pickupLng" DOUBLE PRECISION NOT NULL,
    "pickupAddress" TEXT,
    "dropoffLat" DOUBLE PRECISION,
    "dropoffLng" DOUBLE PRECISION,
    "dropoffAddress" TEXT,
    "currentLat" DOUBLE PRECISION,
    "currentLng" DOUBLE PRECISION,
    "baseFare" DECIMAL(10,2) NOT NULL,
    "perKmRate" DECIMAL(10,2) NOT NULL,
    "estimatedDistanceKm" DOUBLE PRECISION,
    "actualDistanceKm" DOUBLE PRECISION,
    "totalAmount" DECIMAL(10,2),
    "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "isPaid" BOOLEAN NOT NULL DEFAULT false,
    "razorpayOrderId" TEXT,
    "razorpayPaymentId" TEXT,
    "emergencyNotes" TEXT,
    "sosNotified" BOOLEAN NOT NULL DEFAULT false,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "driverAssignedAt" TIMESTAMP(3),
    "arrivedAtPickupAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ambulance_bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctor_bookings" (
    "id" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "doctorId" TEXT,
    "consultationType" "ConsultationType" NOT NULL,
    "bookingMode" "BookingMode" NOT NULL,
    "speciality" TEXT,
    "symptoms" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "severityLevel" "SeverityLevel",
    "patientDetails" TEXT NOT NULL,
    "address" TEXT,
    "addressLat" DOUBLE PRECISION,
    "addressLng" DOUBLE PRECISION,
    "scheduledAt" TIMESTAMP(3) NOT NULL,
    "status" "BookingStatus" NOT NULL DEFAULT 'PENDING',
    "amount" DECIMAL(10,2) NOT NULL,
    "paymentMethod" "PaymentMethod" NOT NULL DEFAULT 'ONLINE',
    "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "isPaid" BOOLEAN NOT NULL DEFAULT false,
    "razorpayOrderId" TEXT,
    "razorpayPaymentId" TEXT,
    "completionOtp" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "doctor_bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_payment_splits" (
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

-- CreateTable
CREATE TABLE "nursing_services" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'Standard',
    "description" TEXT,
    "basePrice" DECIMAL(10,2),
    "perDayPrice" DECIMAL(10,2),
    "strikeBasePrice" DECIMAL(10,2),
    "strikePerDayPrice" DECIMAL(10,2),
    "displayOrder" INTEGER NOT NULL DEFAULT 0,
    "iconUrl" TEXT,
    "rating" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "bookedCount" INTEGER NOT NULL DEFAULT 0,
    "aboutText" TEXT,
    "bulletPoints" JSONB,
    "badges" JSONB,
    "whoIsItFor" JSONB,
    "serviceDetails" JSONB,
    "faqs" JSONB,
    "trustAndGuidelines" JSONB,
    "benefits" JSONB,
    "whatsIncluded" JSONB,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "nursing_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "duration_discounts" (
    "id" TEXT NOT NULL,
    "serviceType" "ServiceType",
    "minDays" INTEGER NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "label" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "duration_discounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "care_plans" (
    "id" TEXT NOT NULL,
    "nursingServiceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "durationDays" INTEGER NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,
    "strikePrice" DECIMAL(10,2),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "care_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nursing_requests" (
    "id" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "nurseId" TEXT,
    "nursingServiceId" TEXT NOT NULL,
    "carePlanId" TEXT,
    "shiftType" TEXT,
    "nurseCount" INTEGER NOT NULL DEFAULT 1,
    "visitsPerDay" INTEGER NOT NULL DEFAULT 1,
    "visitTimes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "visitDates" TIMESTAMP(3)[] DEFAULT ARRAY[]::TIMESTAMP(3)[],
    "consumables" JSONB,
    "patientDetails" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "prescriptionUrl" TEXT,
    "startLocationLat" DOUBLE PRECISION,
    "startLocationLng" DOUBLE PRECISION,
    "scheduledAt" TIMESTAMP(3) NOT NULL,
    "status" "NursingRequestStatus" NOT NULL DEFAULT 'PENDING',
    "estimatedPrice" DECIMAL(10,2) NOT NULL,
    "paymentMethod" "PaymentMethod" NOT NULL DEFAULT 'ONLINE',
    "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "isPaid" BOOLEAN NOT NULL DEFAULT false,
    "razorpayOrderId" TEXT,
    "razorpayPaymentId" TEXT,
    "completionOtp" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "nursing_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nursing_reports" (
    "id" TEXT NOT NULL,
    "nursingRequestId" TEXT NOT NULL,
    "fileUrl" TEXT NOT NULL,
    "description" TEXT,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nursing_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nursing_request_timelines" (
    "id" TEXT NOT NULL,
    "nursingRequestId" TEXT NOT NULL,
    "status" "NursingRequestStatus" NOT NULL,
    "notes" TEXT,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nursing_request_timelines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_educations" (
    "id" TEXT NOT NULL,
    "staffProfileId" TEXT NOT NULL,
    "degreeName" TEXT NOT NULL,
    "universityName" TEXT NOT NULL,
    "yearOfCompletion" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_educations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_documents" (
    "id" TEXT NOT NULL,
    "staffProfileId" TEXT NOT NULL,
    "documentType" TEXT NOT NULL,
    "fileUrl" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "profile_edit_requests" (
    "id" TEXT NOT NULL,
    "staffProfileId" TEXT NOT NULL,
    "requestedChanges" TEXT NOT NULL,
    "status" "ReviewStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "profile_edit_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consultation_summaries" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "isCompleted" BOOLEAN NOT NULL,
    "incompleteReason" TEXT,
    "vitalsBloodPressure" TEXT,
    "vitalsBloodSugar" TEXT,
    "vitalsHeartRate" TEXT,
    "vitalsOxygenLevel" TEXT,
    "vitalsTemperature" TEXT,
    "vitalsWeight" TEXT,
    "vitalsOther" TEXT,
    "summary" TEXT,
    "doctorNote" TEXT,
    "diagnosis" TEXT,
    "followUpRequired" BOOLEAN NOT NULL DEFAULT false,
    "nextVisitDate" TIMESTAMP(3),
    "followUpNotes" TEXT,
    "prescriptionUrl" TEXT,
    "attachments" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "consultation_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "medications" (
    "id" TEXT NOT NULL,
    "consultationSummaryId" TEXT NOT NULL,
    "medicineName" TEXT NOT NULL,
    "dose" TEXT NOT NULL,
    "duration" TEXT NOT NULL,
    "frequency" TEXT NOT NULL,
    "instructions" TEXT,
    "beforeAfterFood" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "medications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_rooms" (
    "id" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "staffProfileId" TEXT NOT NULL,
    "lastMessage" TEXT,
    "lastMessageTime" TIMESTAMP(3),
    "unreadCountPatient" INTEGER NOT NULL DEFAULT 0,
    "unreadCountStaff" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chat_rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_messages" (
    "id" TEXT NOT NULL,
    "chatRoomId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "senderType" "Role" NOT NULL,
    "message" TEXT NOT NULL,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "mediaUrl" TEXT,
    "locationLat" DOUBLE PRECISION,
    "locationLng" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctor_booking_timelines" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "metadata" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "doctor_booking_timelines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_configs" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,

    CONSTRAINT "app_configs_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "app_service_categories" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "image" TEXT,
    "color" TEXT,
    "bg" TEXT,
    "order" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "app_service_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_sessions" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT,
    "nursingRequestId" TEXT,
    "dayNumber" INTEGER NOT NULL,
    "date" DATE NOT NULL,
    "otp" TEXT NOT NULL,
    "isCompleted" BOOLEAN NOT NULL DEFAULT false,
    "verifiedAt" TIMESTAMP(3),
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "attendance_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_categories" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "iconUrl" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_products" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "genericName" TEXT,
    "brandName" TEXT,
    "description" TEXT,
    "sku" TEXT,
    "barcode" TEXT,
    "dosageForm" TEXT,
    "strength" TEXT,
    "unit" TEXT,
    "packSize" TEXT,
    "purchasePrice" DECIMAL(10,2),
    "price" DECIMAL(10,2) NOT NULL,
    "mrp" DECIMAL(10,2),
    "taxPercentage" DECIMAL(5,2),
    "discountPrice" DECIMAL(10,2),
    "reorderLevel" INTEGER NOT NULL DEFAULT 10,
    "requiresPrescription" BOOLEAN NOT NULL DEFAULT false,
    "inStock" BOOLEAN NOT NULL DEFAULT true,
    "stockQuantity" INTEGER NOT NULL DEFAULT 0,
    "imageUrl" TEXT,
    "images" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "manufacturer" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "categoryId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_variants" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "packSize" TEXT NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,
    "mrp" DECIMAL(10,2),
    "sku" TEXT,
    "stockQuantity" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_variants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_batches" (
    "id" TEXT NOT NULL,
    "batchNumber" TEXT NOT NULL,
    "manufacturingDate" DATE,
    "expiryDate" DATE NOT NULL,
    "quantity" INTEGER NOT NULL,
    "remainingQuantity" INTEGER NOT NULL,
    "purchasePrice" DECIMAL(10,2) NOT NULL,
    "sellingPrice" DECIMAL(10,2) NOT NULL,
    "productId" TEXT NOT NULL,
    "purchaseItemId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_suppliers" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contactPerson" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "address" TEXT,
    "gstNumber" TEXT,
    "paymentTerms" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_suppliers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_purchases" (
    "id" TEXT NOT NULL,
    "invoiceNumber" TEXT NOT NULL,
    "purchaseDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "subTotal" DECIMAL(10,2) NOT NULL,
    "taxTotal" DECIMAL(10,2) NOT NULL,
    "discount" DECIMAL(10,2) NOT NULL,
    "grandTotal" DECIMAL(10,2) NOT NULL,
    "paymentStatus" TEXT NOT NULL,
    "paymentMethod" TEXT,
    "notes" TEXT,
    "supplierId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_purchases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_purchase_items" (
    "id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "purchasePrice" DECIMAL(10,2) NOT NULL,
    "mrp" DECIMAL(10,2),
    "taxPercentage" DECIMAL(5,2),
    "total" DECIMAL(10,2) NOT NULL,
    "batchNumber" TEXT,
    "manufacturingDate" DATE,
    "expiryDate" DATE,
    "purchaseId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_purchase_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_customers" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "email" TEXT,
    "dob" DATE,
    "gender" TEXT,
    "address" TEXT,
    "city" TEXT,
    "state" TEXT,
    "postalCode" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_sales" (
    "id" TEXT NOT NULL,
    "invoiceNumber" TEXT NOT NULL,
    "saleDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "subTotal" DECIMAL(10,2) NOT NULL,
    "taxTotal" DECIMAL(10,2) NOT NULL,
    "discount" DECIMAL(10,2) NOT NULL,
    "grandTotal" DECIMAL(10,2) NOT NULL,
    "paymentMethod" TEXT NOT NULL,
    "paymentStatus" TEXT NOT NULL,
    "customerId" TEXT,
    "prescriptionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_sales_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_sale_items" (
    "id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPrice" DECIMAL(10,2) NOT NULL,
    "taxPercentage" DECIMAL(5,2),
    "total" DECIMAL(10,2) NOT NULL,
    "saleId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "batchId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_sale_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_prescriptions" (
    "id" TEXT NOT NULL,
    "doctorName" TEXT,
    "doctorRegNumber" TEXT,
    "prescriptionDate" DATE,
    "prescriptionImage" TEXT,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "customerId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_prescriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pharmacy_inventory_txns" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "referenceId" TEXT,
    "notes" TEXT,
    "productId" TEXT NOT NULL,
    "batchId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pharmacy_inventory_txns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patient_addresses" (
    "id" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT 'HOME',
    "street" TEXT NOT NULL,
    "city" TEXT,
    "state" TEXT,
    "zipCode" TEXT,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "patient_addresses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "saved_patient_details" (
    "id" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "age" INTEGER NOT NULL,
    "gender" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "relation" TEXT NOT NULL DEFAULT 'Self',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "saved_patient_details_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coupons" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "title" TEXT,
    "description" TEXT,
    "discountType" "CouponDiscountType" NOT NULL DEFAULT 'PERCENTAGE',
    "discountValue" DOUBLE PRECISION NOT NULL,
    "maxDiscount" DOUBLE PRECISION,
    "minOrderValue" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "features" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "serviceTypes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "badgeColor" TEXT,
    "validFrom" TIMESTAMP(3),
    "validUntil" TIMESTAMP(3),
    "usageLimit" INTEGER,
    "perUserLimit" INTEGER,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "coupons_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coupon_redemptions" (
    "id" TEXT NOT NULL,
    "couponId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "bookingId" TEXT,
    "code" TEXT NOT NULL,
    "discount" DOUBLE PRECISION NOT NULL,
    "orderValue" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coupon_redemptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_categories" (
    "id" TEXT NOT NULL,
    "section" "LabSection" NOT NULL,
    "name" TEXT NOT NULL,
    "iconUrl" TEXT,
    "imageUrl" TEXT,
    "bgColor" TEXT,
    "order" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lab_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_tests" (
    "id" TEXT NOT NULL,
    "categoryId" TEXT,
    "name" TEXT NOT NULL,
    "about" TEXT,
    "parametersCount" INTEGER NOT NULL DEFAULT 0,
    "imageUrl" TEXT,
    "price" DOUBLE PRECISION NOT NULL,
    "originalPrice" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "discountLabel" TEXT,
    "fasting" TEXT,
    "reportTime" TEXT,
    "gender" TEXT,
    "ageGroup" TEXT,
    "sampleType" TEXT,
    "isAtHome" BOOLEAN NOT NULL DEFAULT true,
    "rating" DOUBLE PRECISION NOT NULL DEFAULT 4.5,
    "bookingsLabel" TEXT,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "highlights" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "pricingTiers" JSONB,
    "includedTests" JSONB,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isFeatured" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lab_tests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lab_test_packages" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "subtests" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lab_test_packages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "locations" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "state" TEXT,
    "pincode" TEXT,
    "centerLat" DOUBLE PRECISION NOT NULL,
    "centerLng" DOUBLE PRECISION NOT NULL,
    "radiusKm" DOUBLE PRECISION NOT NULL DEFAULT 15,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_locations" (
    "id" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "nursingServiceId" TEXT NOT NULL,
    "radiusKm" DOUBLE PRECISION,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "service_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_radius_requests" (
    "id" TEXT NOT NULL,
    "staffProfileId" TEXT NOT NULL,
    "currentRadiusKm" DOUBLE PRECISION NOT NULL,
    "requestedRadiusKm" DOUBLE PRECISION NOT NULL,
    "reason" TEXT,
    "status" "RadiusRequestStatus" NOT NULL DEFAULT 'PENDING',
    "reviewedByUserId" TEXT,
    "reviewNote" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_radius_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "custom_pages" (
    "id" TEXT NOT NULL,
    "type" "PageType" NOT NULL DEFAULT 'SERVICE_LOCATION',
    "status" "PageStatus" NOT NULL DEFAULT 'DRAFT',
    "title" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "serviceId" TEXT,
    "locationId" TEXT,
    "shortDescription" TEXT,
    "mainDescription" TEXT,
    "blocks" JSONB NOT NULL DEFAULT '[]',
    "highlights" JSONB NOT NULL DEFAULT '[]',
    "benefits" JSONB NOT NULL DEFAULT '[]',
    "whatsIncluded" JSONB NOT NULL DEFAULT '[]',
    "faqs" JSONB NOT NULL DEFAULT '[]',
    "featuredImageUrl" TEXT,
    "featuredImageAlt" TEXT,
    "galleryImages" JSONB NOT NULL DEFAULT '[]',
    "videoUrl" TEXT,
    "priceAmount" DECIMAL(10,2),
    "priceNote" TEXT,
    "ctaText" TEXT DEFAULT 'Book Now',
    "ctaLink" TEXT,
    "showWhatsApp" BOOLEAN NOT NULL DEFAULT true,
    "seoTitle" TEXT,
    "metaDescription" TEXT,
    "focusKeyword" TEXT,
    "secondaryKeywords" JSONB NOT NULL DEFAULT '[]',
    "h2Titles" JSONB NOT NULL DEFAULT '[]',
    "h3Titles" JSONB NOT NULL DEFAULT '[]',
    "canonicalUrl" TEXT,
    "robots" "RobotsDirective" NOT NULL DEFAULT 'INDEX_FOLLOW',
    "includeInSitemap" BOOLEAN NOT NULL DEFAULT true,
    "sitemapPriority" DOUBLE PRECISION NOT NULL DEFAULT 0.8,
    "changeFrequency" "ChangeFrequency" NOT NULL DEFAULT 'WEEKLY',
    "schemaType" TEXT DEFAULT 'LocalBusiness',
    "schemaJson" JSONB,
    "ogTitle" TEXT,
    "ogDescription" TEXT,
    "ogImageUrl" TEXT,
    "seoScore" INTEGER NOT NULL DEFAULT 0,
    "seoIssues" JSONB NOT NULL DEFAULT '[]',
    "template" TEXT NOT NULL DEFAULT 'service-location',
    "headerStyle" TEXT NOT NULL DEFAULT 'default',
    "footerStyle" TEXT NOT NULL DEFAULT 'default',
    "showBreadcrumb" BOOLEAN NOT NULL DEFAULT true,
    "customCss" TEXT,
    "visibility" "PageVisibility" NOT NULL DEFAULT 'PUBLIC',
    "publishAt" TIMESTAMP(3),
    "publishedAt" TIMESTAMP(3),
    "trashedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "custom_pages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_revisions" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "label" TEXT,
    "snapshot" JSONB NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_redirects" (
    "id" TEXT NOT NULL,
    "fromPath" TEXT NOT NULL,
    "toPath" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL DEFAULT 301,
    "pageId" TEXT,
    "hits" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_redirects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_daily_stats" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "views" INTEGER NOT NULL DEFAULT 0,
    "uniqueVisitors" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "conversions" INTEGER NOT NULL DEFAULT 0,
    "avgTimeSeconds" INTEGER NOT NULL DEFAULT 0,
    "bounceRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "sources" JSONB NOT NULL DEFAULT '{}',
    "devices" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "page_daily_stats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "seo_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "siteName" TEXT NOT NULL DEFAULT 'Docnity',
    "siteUrl" TEXT NOT NULL DEFAULT 'https://docnity.in',
    "defaultTitleSuffix" TEXT DEFAULT '| Docnity',
    "defaultMetaDescription" TEXT,
    "defaultOgImageUrl" TEXT,
    "robotsTxt" TEXT,
    "googleVerification" TEXT,
    "bingVerification" TEXT,
    "gaMeasurementId" TEXT,
    "gscPropertyUrl" TEXT,
    "minIndexableScore" INTEGER NOT NULL DEFAULT 70,
    "minIndexableWords" INTEGER NOT NULL DEFAULT 600,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "seo_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_DoctorProfileToSymptom" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "specialities_name_key" ON "specialities"("name");

-- CreateIndex
CREATE UNIQUE INDEX "symptoms_name_key" ON "symptoms"("name");

-- CreateIndex
CREATE UNIQUE INDEX "doctor_profiles_staffProfileId_key" ON "doctor_profiles"("staffProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "ambulance_bookings_razorpayOrderId_key" ON "ambulance_bookings"("razorpayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "ambulance_bookings_razorpayPaymentId_key" ON "ambulance_bookings"("razorpayPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "doctor_bookings_razorpayOrderId_key" ON "doctor_bookings"("razorpayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "doctor_bookings_razorpayPaymentId_key" ON "doctor_bookings"("razorpayPaymentId");

-- CreateIndex
CREATE INDEX "booking_payment_splits_bookingId_idx" ON "booking_payment_splits"("bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "duration_discounts_serviceType_minDays_key" ON "duration_discounts"("serviceType", "minDays");

-- CreateIndex
CREATE UNIQUE INDEX "nursing_requests_razorpayOrderId_key" ON "nursing_requests"("razorpayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "nursing_requests_razorpayPaymentId_key" ON "nursing_requests"("razorpayPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "consultation_summaries_bookingId_key" ON "consultation_summaries"("bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "chat_rooms_patientId_staffProfileId_key" ON "chat_rooms"("patientId", "staffProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_categories_name_key" ON "pharmacy_categories"("name");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_products_sku_key" ON "pharmacy_products"("sku");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_products_barcode_key" ON "pharmacy_products"("barcode");

-- CreateIndex
CREATE INDEX "product_variants_productId_idx" ON "product_variants"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_batches_productId_batchNumber_key" ON "pharmacy_batches"("productId", "batchNumber");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_purchases_invoiceNumber_key" ON "pharmacy_purchases"("invoiceNumber");

-- CreateIndex
CREATE UNIQUE INDEX "pharmacy_sales_invoiceNumber_key" ON "pharmacy_sales"("invoiceNumber");

-- CreateIndex
CREATE UNIQUE INDEX "coupons_code_key" ON "coupons"("code");

-- CreateIndex
CREATE INDEX "coupon_redemptions_couponId_idx" ON "coupon_redemptions"("couponId");

-- CreateIndex
CREATE INDEX "coupon_redemptions_userId_idx" ON "coupon_redemptions"("userId");

-- CreateIndex
CREATE INDEX "lab_tests_categoryId_idx" ON "lab_tests"("categoryId");

-- CreateIndex
CREATE INDEX "locations_isActive_idx" ON "locations"("isActive");

-- CreateIndex
CREATE INDEX "service_locations_nursingServiceId_idx" ON "service_locations"("nursingServiceId");

-- CreateIndex
CREATE UNIQUE INDEX "service_locations_locationId_nursingServiceId_key" ON "service_locations"("locationId", "nursingServiceId");

-- CreateIndex
CREATE INDEX "staff_radius_requests_status_createdAt_idx" ON "staff_radius_requests"("status", "createdAt");

-- CreateIndex
CREATE INDEX "staff_radius_requests_staffProfileId_createdAt_idx" ON "staff_radius_requests"("staffProfileId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "custom_pages_slug_key" ON "custom_pages"("slug");

-- CreateIndex
CREATE INDEX "custom_pages_status_publishAt_idx" ON "custom_pages"("status", "publishAt");

-- CreateIndex
CREATE INDEX "custom_pages_type_idx" ON "custom_pages"("type");

-- CreateIndex
CREATE INDEX "custom_pages_serviceId_idx" ON "custom_pages"("serviceId");

-- CreateIndex
CREATE INDEX "custom_pages_locationId_idx" ON "custom_pages"("locationId");

-- CreateIndex
CREATE INDEX "custom_pages_seoScore_idx" ON "custom_pages"("seoScore");

-- CreateIndex
CREATE INDEX "page_revisions_pageId_createdAt_idx" ON "page_revisions"("pageId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "page_redirects_fromPath_key" ON "page_redirects"("fromPath");

-- CreateIndex
CREATE INDEX "page_daily_stats_date_idx" ON "page_daily_stats"("date");

-- CreateIndex
CREATE UNIQUE INDEX "page_daily_stats_pageId_date_key" ON "page_daily_stats"("pageId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "_DoctorProfileToSymptom_AB_unique" ON "_DoctorProfileToSymptom"("A", "B");

-- CreateIndex
CREATE INDEX "_DoctorProfileToSymptom_B_index" ON "_DoctorProfileToSymptom"("B");

-- CreateIndex
CREATE UNIQUE INDEX "patient_wallet_transactions_gatewayOrderId_key" ON "patient_wallet_transactions"("gatewayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "reviews_nursingRequestId_key" ON "reviews"("nursingRequestId");

-- CreateIndex
CREATE UNIQUE INDEX "reviews_doctorBookingId_key" ON "reviews"("doctorBookingId");

-- CreateIndex
CREATE UNIQUE INDEX "service_bookings_idempotencyKey_key" ON "service_bookings"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "staff_profiles_registrationReferenceNo_key" ON "staff_profiles"("registrationReferenceNo");

-- CreateIndex
CREATE INDEX "wallet_transactions_staffProfileId_createdAt_idx" ON "wallet_transactions"("staffProfileId", "createdAt");

-- CreateIndex
CREATE INDEX "wallet_transactions_vendorProfileId_createdAt_idx" ON "wallet_transactions"("vendorProfileId", "createdAt");

-- AddForeignKey
ALTER TABLE "doctor_profiles" ADD CONSTRAINT "doctor_profiles_staffProfileId_fkey" FOREIGN KEY ("staffProfileId") REFERENCES "staff_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_profiles" ADD CONSTRAINT "doctor_profiles_specialityId_fkey" FOREIGN KEY ("specialityId") REFERENCES "specialities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_availabilities" ADD CONSTRAINT "doctor_availabilities_doctorProfileId_fkey" FOREIGN KEY ("doctorProfileId") REFERENCES "doctor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_staffProfileId_fkey" FOREIGN KEY ("staffProfileId") REFERENCES "staff_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_vendorProfileId_fkey" FOREIGN KEY ("vendorProfileId") REFERENCES "vendor_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_doctorBookingId_fkey" FOREIGN KEY ("doctorBookingId") REFERENCES "doctor_bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_nursingRequestId_fkey" FOREIGN KEY ("nursingRequestId") REFERENCES "nursing_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_labBookingId_fkey" FOREIGN KEY ("labBookingId") REFERENCES "lab_test_bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_pharmacyOrderId_fkey" FOREIGN KEY ("pharmacyOrderId") REFERENCES "pharmacy_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_pharmacyInventoryTxnId_fkey" FOREIGN KEY ("pharmacyInventoryTxnId") REFERENCES "pharmacy_inventory_txns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_nursingRequestId_fkey" FOREIGN KEY ("nursingRequestId") REFERENCES "nursing_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_doctorBookingId_fkey" FOREIGN KEY ("doctorBookingId") REFERENCES "doctor_bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ambulance_bookings" ADD CONSTRAINT "ambulance_bookings_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "patient_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ambulance_bookings" ADD CONSTRAINT "ambulance_bookings_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "staff_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_bookings" ADD CONSTRAINT "doctor_bookings_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "patient_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_bookings" ADD CONSTRAINT "doctor_bookings_doctorId_fkey" FOREIGN KEY ("doctorId") REFERENCES "doctor_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_payment_splits" ADD CONSTRAINT "booking_payment_splits_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "care_plans" ADD CONSTRAINT "care_plans_nursingServiceId_fkey" FOREIGN KEY ("nursingServiceId") REFERENCES "nursing_services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nursing_requests" ADD CONSTRAINT "nursing_requests_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "patient_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nursing_requests" ADD CONSTRAINT "nursing_requests_nurseId_fkey" FOREIGN KEY ("nurseId") REFERENCES "staff_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nursing_requests" ADD CONSTRAINT "nursing_requests_nursingServiceId_fkey" FOREIGN KEY ("nursingServiceId") REFERENCES "nursing_services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nursing_requests" ADD CONSTRAINT "nursing_requests_carePlanId_fkey" FOREIGN KEY ("carePlanId") REFERENCES "care_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nursing_reports" ADD CONSTRAINT "nursing_reports_nursingRequestId_fkey" FOREIGN KEY ("nursingRequestId") REFERENCES "nursing_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nursing_request_timelines" ADD CONSTRAINT "nursing_request_timelines_nursingRequestId_fkey" FOREIGN KEY ("nursingRequestId") REFERENCES "nursing_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_educations" ADD CONSTRAINT "staff_educations_staffProfileId_fkey" FOREIGN KEY ("staffProfileId") REFERENCES "staff_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_documents" ADD CONSTRAINT "staff_documents_staffProfileId_fkey" FOREIGN KEY ("staffProfileId") REFERENCES "staff_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "profile_edit_requests" ADD CONSTRAINT "profile_edit_requests_staffProfileId_fkey" FOREIGN KEY ("staffProfileId") REFERENCES "staff_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consultation_summaries" ADD CONSTRAINT "consultation_summaries_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "doctor_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "medications" ADD CONSTRAINT "medications_consultationSummaryId_fkey" FOREIGN KEY ("consultationSummaryId") REFERENCES "consultation_summaries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_rooms" ADD CONSTRAINT "chat_rooms_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_rooms" ADD CONSTRAINT "chat_rooms_staffProfileId_fkey" FOREIGN KEY ("staffProfileId") REFERENCES "staff_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_chatRoomId_fkey" FOREIGN KEY ("chatRoomId") REFERENCES "chat_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_booking_timelines" ADD CONSTRAINT "doctor_booking_timelines_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "doctor_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_sessions" ADD CONSTRAINT "attendance_sessions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_sessions" ADD CONSTRAINT "attendance_sessions_nursingRequestId_fkey" FOREIGN KEY ("nursingRequestId") REFERENCES "nursing_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_products" ADD CONSTRAINT "pharmacy_products_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "pharmacy_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_variants" ADD CONSTRAINT "product_variants_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pharmacy_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_batches" ADD CONSTRAINT "pharmacy_batches_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pharmacy_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_batches" ADD CONSTRAINT "pharmacy_batches_purchaseItemId_fkey" FOREIGN KEY ("purchaseItemId") REFERENCES "pharmacy_purchase_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_purchases" ADD CONSTRAINT "pharmacy_purchases_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "pharmacy_suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_purchase_items" ADD CONSTRAINT "pharmacy_purchase_items_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "pharmacy_purchases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_purchase_items" ADD CONSTRAINT "pharmacy_purchase_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pharmacy_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_sales" ADD CONSTRAINT "pharmacy_sales_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "pharmacy_customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_sales" ADD CONSTRAINT "pharmacy_sales_prescriptionId_fkey" FOREIGN KEY ("prescriptionId") REFERENCES "pharmacy_prescriptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_sale_items" ADD CONSTRAINT "pharmacy_sale_items_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "pharmacy_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_sale_items" ADD CONSTRAINT "pharmacy_sale_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pharmacy_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_sale_items" ADD CONSTRAINT "pharmacy_sale_items_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "pharmacy_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_prescriptions" ADD CONSTRAINT "pharmacy_prescriptions_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "pharmacy_customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pharmacy_inventory_txns" ADD CONSTRAINT "pharmacy_inventory_txns_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pharmacy_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_addresses" ADD CONSTRAINT "patient_addresses_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "saved_patient_details" ADD CONSTRAINT "saved_patient_details_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "patient_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "coupons"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_tests" ADD CONSTRAINT "lab_tests_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "lab_categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_locations" ADD CONSTRAINT "service_locations_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "locations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_locations" ADD CONSTRAINT "service_locations_nursingServiceId_fkey" FOREIGN KEY ("nursingServiceId") REFERENCES "nursing_services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_radius_requests" ADD CONSTRAINT "staff_radius_requests_staffProfileId_fkey" FOREIGN KEY ("staffProfileId") REFERENCES "staff_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_pages" ADD CONSTRAINT "custom_pages_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "nursing_services"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_pages" ADD CONSTRAINT "custom_pages_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "locations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_pages" ADD CONSTRAINT "custom_pages_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_revisions" ADD CONSTRAINT "page_revisions_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "custom_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_redirects" ADD CONSTRAINT "page_redirects_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "custom_pages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_daily_stats" ADD CONSTRAINT "page_daily_stats_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "custom_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_DoctorProfileToSymptom" ADD CONSTRAINT "_DoctorProfileToSymptom_A_fkey" FOREIGN KEY ("A") REFERENCES "doctor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_DoctorProfileToSymptom" ADD CONSTRAINT "_DoctorProfileToSymptom_B_fkey" FOREIGN KEY ("B") REFERENCES "symptoms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

