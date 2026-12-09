CREATE TABLE IF NOT EXISTS "booking_reminder_deliveries" (
  "id" TEXT PRIMARY KEY,
  "leaseToken" TEXT NOT NULL,
  "leaseUntil" TIMESTAMP(3) NOT NULL,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "booking_reminder_deliveries_createdAt_idx" ON "booking_reminder_deliveries"("createdAt");

CREATE INDEX IF NOT EXISTS "attendance_sessions_date_isCompleted_idx" ON "attendance_sessions"("date", "isCompleted");
CREATE INDEX IF NOT EXISTS "attendance_sessions_bookingId_date_idx" ON "attendance_sessions"("bookingId", "date");
CREATE INDEX IF NOT EXISTS "attendance_sessions_nursingRequestId_date_idx" ON "attendance_sessions"("nursingRequestId", "date");
