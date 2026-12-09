-- Deleting becomes a per-role grant with an optional daily cap.
-- Additive only, and safe to run twice (the production DB was built with
-- `db push`, so this may be applied by hand with `prisma db execute`).
ALTER TABLE "access_roles" ADD COLUMN IF NOT EXISTS "canDelete" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "access_roles" ADD COLUMN IF NOT EXISTS "dailyDeleteLimit" INTEGER;

-- Per team member, per Asia/Kolkata calendar day, how many records they deleted.
CREATE TABLE IF NOT EXISTS "admin_delete_usage" (
    "userId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_delete_usage_pkey" PRIMARY KEY ("userId","day")
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'admin_delete_usage_userId_fkey') THEN
    ALTER TABLE "admin_delete_usage" ADD CONSTRAINT "admin_delete_usage_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
