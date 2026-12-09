-- Lab reports, and the letterheads stamped onto them.
CREATE TYPE "LetterheadPages" AS ENUM ('FIRST', 'ALL');
CREATE TYPE "LabReportStatus" AS ENUM ('DRAFT', 'RELEASED');

CREATE TABLE "lab_letterheads" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "fileKey" TEXT NOT NULL,
    "fileType" TEXT NOT NULL,
    "placement" JSONB NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_letterheads_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "lab_reports" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "fileKey" TEXT,
    "letterheadId" TEXT,
    "placement" JSONB,
    "status" "LabReportStatus" NOT NULL DEFAULT 'DRAFT',
    "releasedAt" TIMESTAMP(3),
    "notes" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_reports_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "lab_reports_bookingId_idx" ON "lab_reports"("bookingId");

ALTER TABLE "lab_reports"
    ADD CONSTRAINT "lab_reports_bookingId_fkey"
    FOREIGN KEY ("bookingId") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "lab_reports"
    ADD CONSTRAINT "lab_reports_letterheadId_fkey"
    FOREIGN KEY ("letterheadId") REFERENCES "lab_letterheads"("id") ON DELETE SET NULL ON UPDATE CASCADE;
