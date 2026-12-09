-- Admin-managed booking locks (closed dates / time windows) and shifts.
CREATE TABLE IF NOT EXISTS "booking_slot_locks" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'ALL',
    "serviceType" TEXT,
    "nursingServiceId" TEXT,
    "staffProfileId" TEXT,
    "fromDate" TEXT NOT NULL,
    "toDate" TEXT NOT NULL,
    "startTime" TEXT,
    "endTime" TEXT,
    "reason" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "booking_slot_locks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "booking_slot_locks_fromDate_toDate_idx" ON "booking_slot_locks"("fromDate", "toDate");
CREATE INDEX IF NOT EXISTS "booking_slot_locks_scope_idx" ON "booking_slot_locks"("scope");

CREATE TABLE IF NOT EXISTS "service_shifts" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "startTime" TEXT,
    "hours" INTEGER,
    "pricingMode" TEXT NOT NULL DEFAULT 'MULTIPLIER',
    "value" DECIMAL(10,2) NOT NULL,
    "nursingServiceIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "displayOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "service_shifts_pkey" PRIMARY KEY ("id")
);

-- The four shifts the app offered before shifts were managed, at the same
-- prices, so bookings from builds that still send the shift by name keep
-- pricing exactly as they did.
INSERT INTO "service_shifts" ("id", "name", "description", "startTime", "hours", "pricingMode", "value", "displayOrder", "updatedAt")
SELECT gen_random_uuid()::text, v.name, v.description, v.start_time, v.hours, 'MULTIPLIER', v.value, v.ord, CURRENT_TIMESTAMP
FROM (VALUES
  ('12 Hours', 'Day/Night', '08:00', 12, 1.00, 0),
  ('24 Hours', 'Live-in', '08:00', 24, 1.50, 1),
  ('Day Shift', '8 AM - 8 PM', '08:00', 12, 0.95, 2),
  ('Night Shift', '8 PM - 8 AM', '20:00', 12, 0.95, 3)
) AS v(name, description, start_time, hours, value, ord)
WHERE NOT EXISTS (SELECT 1 FROM "service_shifts");
