ALTER TABLE "doctor_profiles"
  ADD COLUMN "homeConsultationFee" INTEGER,
  ADD COLUMN "videoConsultationFee" INTEGER,
  ADD COLUMN "homePlatformCommission" INTEGER,
  ADD COLUMN "videoPlatformCommission" INTEGER;

UPDATE "doctor_profiles" SET
  "homeConsultationFee" = "consultationFee",
  "videoConsultationFee" = "consultationFee",
  "homePlatformCommission" = "platformCommission",
  "videoPlatformCommission" = "platformCommission";

CREATE TABLE "doctor_fee_requests" (
  "id" TEXT NOT NULL,
  "doctorProfileId" TEXT NOT NULL,
  "homeConsultationFee" INTEGER NOT NULL CHECK ("homeConsultationFee" >= 0),
  "videoConsultationFee" INTEGER NOT NULL CHECK ("videoConsultationFee" >= 0),
  "reason" TEXT,
  "status" "ReviewStatus" NOT NULL DEFAULT 'PENDING',
  "reviewNote" TEXT,
  "reviewedBy" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "doctor_fee_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "doctor_fee_requests_doctorProfileId_fkey" FOREIGN KEY ("doctorProfileId")
    REFERENCES "doctor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "doctor_fee_requests_doctorProfileId_createdAt_idx"
  ON "doctor_fee_requests"("doctorProfileId", "createdAt");
CREATE UNIQUE INDEX "doctor_fee_requests_one_pending"
  ON "doctor_fee_requests"("doctorProfileId") WHERE "status" = 'PENDING';
