-- CreateEnum
CREATE TYPE "InstantVisitStatus" AS ENUM ('AWAITING_PAYMENT', 'ADMIN_QUEUE', 'BROADCASTING', 'ASSIGNED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "InstantChargeType" AS ENUM ('FLAT', 'PERCENT');

-- CreateTable
CREATE TABLE "instant_visit_zones" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "centerLat" DOUBLE PRECISION NOT NULL,
    "centerLng" DOUBLE PRECISION NOT NULL,
    "radiusKm" DOUBLE PRECISION NOT NULL DEFAULT 10,
    "baseFee" DECIMAL(10,2) NOT NULL,
    "doctorSharePercent" DECIMAL(5,2) NOT NULL DEFAULT 80.00,
    "defaultBroadcastRadiusKm" DOUBLE PRECISION NOT NULL DEFAULT 5,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "instant_visit_zones_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "instant_visit_charges" (
    "id" TEXT NOT NULL,
    "zoneId" TEXT,
    "label" TEXT NOT NULL,
    "chargeType" "InstantChargeType" NOT NULL DEFAULT 'FLAT',
    "value" DECIMAL(10,2) NOT NULL,
    "startMinute" INTEGER,
    "endMinute" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "instant_visit_charges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "instant_visits" (
    "id" TEXT NOT NULL,
    "zoneId" TEXT NOT NULL,
    "status" "InstantVisitStatus" NOT NULL,
    "speciality" TEXT,
    "baseFee" DECIMAL(10,2) NOT NULL,
    "extraCharges" JSONB NOT NULL,
    "listPrice" DECIMAL(10,2) NOT NULL,
    "broadcastRadiusKm" DOUBLE PRECISION,
    "broadcastAt" TIMESTAMP(3),
    "assignedStaffId" TEXT,
    "assignedVia" TEXT,
    "assignedAt" TIMESTAMP(3),
    "assignedByUserId" TEXT,
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "instant_visits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "instant_visit_offers" (
    "id" TEXT NOT NULL,
    "visitId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "distanceKm" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "instant_visit_offers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "instant_visit_zones_isActive_idx" ON "instant_visit_zones"("isActive");

-- CreateIndex
CREATE INDEX "instant_visit_charges_zoneId_isActive_idx" ON "instant_visit_charges"("zoneId", "isActive");

-- CreateIndex
CREATE INDEX "instant_visits_status_createdAt_idx" ON "instant_visits"("status", "createdAt");

-- CreateIndex
CREATE INDEX "instant_visit_offers_staffId_idx" ON "instant_visit_offers"("staffId");

-- CreateIndex
CREATE UNIQUE INDEX "instant_visit_offers_visitId_staffId_key" ON "instant_visit_offers"("visitId", "staffId");

-- AddForeignKey
ALTER TABLE "instant_visit_charges" ADD CONSTRAINT "instant_visit_charges_zoneId_fkey" FOREIGN KEY ("zoneId") REFERENCES "instant_visit_zones"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "instant_visits" ADD CONSTRAINT "instant_visits_id_fkey" FOREIGN KEY ("id") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "instant_visits" ADD CONSTRAINT "instant_visits_zoneId_fkey" FOREIGN KEY ("zoneId") REFERENCES "instant_visit_zones"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "instant_visit_offers" ADD CONSTRAINT "instant_visit_offers_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "instant_visits"("id") ON DELETE CASCADE ON UPDATE CASCADE;

