-- Care program for subscription members: daily routine (with per-day ticks),
-- medicines (with per-dose logs and stock), and vitals recorded at home.
--
-- Safe by construction:
--   * Additive only: new enums, tables, indexes and foreign keys. No existing
--     table, column or row is altered or rewritten, so no long locks on live
--     tables (only a brief FK-validation lock on "subscription_members").
--   * Idempotent: every statement is guarded, so re-running it after a partial
--     failure (or on a database where it was applied by hand) is a no-op.
--   * Rollback, if ever needed, is dropping the five care_* tables and five
--     Care* enums; nothing else depends on them.

-- ── Enums ───────────────────────────────────────────────────────────────────
DO $$ BEGIN
  CREATE TYPE "CareRoutineType" AS ENUM ('MORNING_CARE', 'MEDICINE', 'MEAL', 'ACTIVITY', 'HYDRATION', 'REST', 'SLEEP', 'CUSTOM');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "CareRoutineLogStatus" AS ENUM ('DONE', 'IN_PROGRESS', 'SKIPPED', 'MISSED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "CareMedicineStatus" AS ENUM ('ACTIVE', 'PAUSED', 'COMPLETED', 'STOPPED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "CareMedicineForm" AS ENUM ('TABLET', 'CAPSULE', 'SYRUP', 'INJECTION', 'DROPS', 'INHALER', 'CREAM', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "CareDoseStatus" AS ENUM ('TAKEN', 'SKIPPED', 'MISSED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── Tables ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "care_routine_items" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "type" "CareRoutineType" NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "time" TEXT NOT NULL,
    "endTime" TEXT,
    "durationMinutes" INTEGER,
    "daysOfWeek" JSONB NOT NULL DEFAULT '[]',
    "targetCount" INTEGER,
    "details" JSONB,
    "reminderEnabled" BOOLEAN NOT NULL DEFAULT true,
    "remindBeforeMinutes" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdByRole" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "updatedByRole" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "care_routine_items_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "care_routine_logs" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "status" "CareRoutineLogStatus" NOT NULL,
    "count" INTEGER,
    "note" TEXT,
    "loggedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "loggedByRole" TEXT NOT NULL,
    "loggedByUserId" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "care_routine_logs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "care_medicines" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "strength" TEXT,
    "form" "CareMedicineForm" NOT NULL DEFAULT 'TABLET',
    "dose" TEXT NOT NULL,
    "doseQuantity" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "times" JSONB NOT NULL DEFAULT '[]',
    "daysOfWeek" JSONB NOT NULL DEFAULT '[]',
    "instructions" TEXT,
    "reason" TEXT,
    "prescribedBy" TEXT,
    "notes" TEXT,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT,
    "status" "CareMedicineStatus" NOT NULL DEFAULT 'ACTIVE',
    "stockQuantity" DOUBLE PRECISION,
    "refillThreshold" DOUBLE PRECISION,
    "reminderEnabled" BOOLEAN NOT NULL DEFAULT true,
    "remindBeforeMinutes" INTEGER NOT NULL DEFAULT 0,
    "createdByRole" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "updatedByRole" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "care_medicines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "care_medicine_logs" (
    "id" TEXT NOT NULL,
    "medicineId" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "time" TEXT NOT NULL,
    "status" "CareDoseStatus" NOT NULL,
    "takenAt" TIMESTAMP(3),
    "note" TEXT,
    "loggedByRole" TEXT NOT NULL,
    "loggedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "care_medicine_logs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "care_vital_readings" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL,
    "systolic" INTEGER,
    "diastolic" INTEGER,
    "pulse" INTEGER,
    "spo2" INTEGER,
    "temperature" DOUBLE PRECISION,
    "sugar" DOUBLE PRECISION,
    "sugarContext" TEXT,
    "weight" DOUBLE PRECISION,
    "respiratoryRate" INTEGER,
    "painScore" INTEGER,
    "note" TEXT,
    "source" TEXT NOT NULL,
    "recordedByUserId" TEXT NOT NULL,
    "recordedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "care_vital_readings_pkey" PRIMARY KEY ("id")
);

-- ── Indexes (tables are new and empty, so plain CREATE INDEX is instant) ────
CREATE INDEX IF NOT EXISTS "care_routine_items_memberId_isActive_sortOrder_idx" ON "care_routine_items"("memberId", "isActive", "sortOrder");
CREATE INDEX IF NOT EXISTS "care_routine_items_subscriptionId_idx" ON "care_routine_items"("subscriptionId");
CREATE INDEX IF NOT EXISTS "care_routine_logs_memberId_date_idx" ON "care_routine_logs"("memberId", "date");
CREATE UNIQUE INDEX IF NOT EXISTS "care_routine_logs_itemId_date_key" ON "care_routine_logs"("itemId", "date");
CREATE INDEX IF NOT EXISTS "care_medicines_memberId_status_idx" ON "care_medicines"("memberId", "status");
CREATE INDEX IF NOT EXISTS "care_medicines_subscriptionId_idx" ON "care_medicines"("subscriptionId");
CREATE INDEX IF NOT EXISTS "care_medicine_logs_memberId_date_idx" ON "care_medicine_logs"("memberId", "date");
CREATE UNIQUE INDEX IF NOT EXISTS "care_medicine_logs_medicineId_date_time_key" ON "care_medicine_logs"("medicineId", "date", "time");
CREATE INDEX IF NOT EXISTS "care_vital_readings_memberId_recordedAt_idx" ON "care_vital_readings"("memberId", "recordedAt");

-- ── Foreign keys ────────────────────────────────────────────────────────────
DO $$ BEGIN
  ALTER TABLE "care_routine_items" ADD CONSTRAINT "care_routine_items_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "subscription_members"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "care_routine_logs" ADD CONSTRAINT "care_routine_logs_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "care_routine_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "care_medicines" ADD CONSTRAINT "care_medicines_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "subscription_members"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "care_medicine_logs" ADD CONSTRAINT "care_medicine_logs_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "care_medicines"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "care_vital_readings" ADD CONSTRAINT "care_vital_readings_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "subscription_members"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
