-- Admin-panel audit trail. Additive only: one new table; nothing existing changes.
CREATE TABLE "admin_activity" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "method" TEXT,
    "path" TEXT,
    "module" TEXT,
    "status" INTEGER,
    "summary" TEXT,
    "ip" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_activity_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "admin_activity_userId_createdAt_idx" ON "admin_activity"("userId", "createdAt");
CREATE INDEX "admin_activity_type_createdAt_idx" ON "admin_activity"("type", "createdAt");
CREATE INDEX "admin_activity_createdAt_idx" ON "admin_activity"("createdAt");
ALTER TABLE "admin_activity" ADD CONSTRAINT "admin_activity_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
