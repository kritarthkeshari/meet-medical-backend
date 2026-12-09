-- Per-provider commission override. NULL = use the role default (AppConfig COMMISSION_PERCENT_*).
ALTER TABLE "staff_profiles" ADD COLUMN IF NOT EXISTS "commissionPercent" DECIMAL(5,2);
ALTER TABLE "vendor_profiles" ADD COLUMN IF NOT EXISTS "commissionPercent" DECIMAL(5,2);
