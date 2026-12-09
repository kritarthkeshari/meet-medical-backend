CREATE TYPE "ProviderRequestKind" AS ENUM ('REGISTRATION', 'PROFILE_COMPLETION');
CREATE TYPE "ProviderRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'SUPERSEDED');
CREATE TABLE "provider_requests" (
  "id" TEXT NOT NULL, "staffProfileId" TEXT NOT NULL,
  "kind" "ProviderRequestKind" NOT NULL, "status" "ProviderRequestStatus" NOT NULL DEFAULT 'PENDING',
  "snapshot" JSONB NOT NULL, "snapshotHash" TEXT,
  "reviewNote" TEXT, "reviewedById" TEXT, "reviewedAt" TIMESTAMP(3),
  "adminNotifiedAt" TIMESTAMP(3), "decisionNotifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "provider_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "provider_requests_staffProfileId_fkey" FOREIGN KEY ("staffProfileId") REFERENCES "staff_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "provider_requests_status_createdAt_id_idx" ON "provider_requests"("status", "createdAt", "id");
CREATE INDEX "provider_requests_staffProfileId_createdAt_idx" ON "provider_requests"("staffProfileId", "createdAt");
CREATE UNIQUE INDEX "provider_requests_one_pending" ON "provider_requests"("staffProfileId") WHERE "status" = 'PENDING';
-- Existing applications remain reviewable. Their live profile version is checked at review.
INSERT INTO "provider_requests" ("id", "staffProfileId", "kind", "snapshot", "createdAt", "updatedAt")
SELECT md5('provider-request:' || s."id")::uuid::text, s."id", 'REGISTRATION', '{"legacy":true}'::jsonb, s."createdAt", CURRENT_TIMESTAMP
FROM "staff_profiles" s
WHERE s."verificationStatus" = 'PENDING' AND s."staffType" IN ('DOCTOR','NURSE','PHYSIOTHERAPIST','CARETAKER')
AND (EXISTS (SELECT 1 FROM "staff_documents" d WHERE d."staffProfileId" = s."id") OR s."registrationData" LIKE '%registrationSubmitted%true%');
