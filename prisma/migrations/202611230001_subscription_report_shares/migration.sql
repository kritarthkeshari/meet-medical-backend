-- Reports shared from a care subscription with family members who have their
-- own Docnity account. Additive and safe to run twice; apply by hand with
-- `prisma db execute` inside BEGIN/COMMIT (the production DB uses `db push`).

CREATE TABLE IF NOT EXISTS "subscription_report_shares" (
    "id" TEXT NOT NULL,
    "reportId" TEXT NOT NULL,
    "sharedByUserId" TEXT NOT NULL,
    "recipientUserId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "note" TEXT,
    "viewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "subscription_report_shares_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "subscription_report_shares_recipientUserId_createdAt_idx" ON "subscription_report_shares"("recipientUserId", "createdAt");
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_report_shares_reportId_recipientUserId_key" ON "subscription_report_shares"("reportId", "recipientUserId");

DO $$ BEGIN
  ALTER TABLE "subscription_report_shares" ADD CONSTRAINT "subscription_report_shares_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "subscription_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
