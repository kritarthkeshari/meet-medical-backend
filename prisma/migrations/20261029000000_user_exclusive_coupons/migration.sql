ALTER TABLE "coupons" ADD COLUMN "assignedUserId" TEXT;
CREATE INDEX "coupons_assignedUserId_idx" ON "coupons"("assignedUserId");
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_assignedUserId_fkey"
  FOREIGN KEY ("assignedUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
