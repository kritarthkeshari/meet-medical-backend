-- Care plans: every billing cycle has its own included services.
--
-- Before: one list of services per plan, each with a monthly quantity
-- (quantityPerMonth). After: each service row belongs to one billing cycle,
-- with its own quantity and whether that quantity is for the whole cycle
-- (CYCLE) or renews each month (MONTH).
--
-- Existing rows keep their meaning: they become the services of every cycle
-- the plan sells (copied once per cycle), with resetEvery = MONTH so the old
-- monthly allowance is unchanged. Admins then edit each cycle on its own.
--
-- Additive and safe to run twice. Apply by hand with `prisma db execute`
-- inside BEGIN/COMMIT (the production DB was built with `db push`).

DO $$ BEGIN CREATE TYPE "SubscriptionResetPeriod" AS ENUM ('MONTH', 'CYCLE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "subscription_plan_benefits" ADD COLUMN IF NOT EXISTS "billingCycle" "SubscriptionBillingCycle";
ALTER TABLE "subscription_plan_benefits" ADD COLUMN IF NOT EXISTS "quantity" INTEGER;
ALTER TABLE "subscription_plan_benefits" ADD COLUMN IF NOT EXISTS "resetEvery" "SubscriptionResetPeriod" NOT NULL DEFAULT 'CYCLE';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'subscription_plan_benefits' AND column_name = 'quantityPerMonth') THEN
    -- Old rows: same allowance, still renewing monthly, assigned to the plan's
    -- first sold cycle (MONTHLY when it has one).
    UPDATE "subscription_plan_benefits" b
    SET "quantity" = b."quantityPerMonth",
        "resetEvery" = 'MONTH',
        "billingCycle" = COALESCE(
          (SELECT p."billingCycle" FROM "subscription_plan_prices" p
            WHERE p."planId" = b."planId"
            ORDER BY array_position(ARRAY['MONTHLY','QUARTERLY','HALF_YEARLY','YEARLY']::text[], p."billingCycle"::text)
            LIMIT 1),
          'MONTHLY')
    WHERE b."billingCycle" IS NULL;

    -- A copy of those services for every other cycle the plan sells.
    INSERT INTO "subscription_plan_benefits"
      ("id", "planId", "billingCycle", "type", "label", "description", "quantity", "resetEvery",
       "frequencyLabel", "perMember", "requiresVisit", "providerRole", "sortOrder", "createdAt", "updatedAt")
    SELECT md5(random()::text || clock_timestamp()::text || b."id" || p."billingCycle"::text)::uuid::text,
           b."planId", p."billingCycle", b."type", b."label", b."description", b."quantity", b."resetEvery",
           b."frequencyLabel", b."perMember", b."requiresVisit", b."providerRole", b."sortOrder", NOW(), NOW()
    FROM "subscription_plan_benefits" b
    JOIN "subscription_plan_prices" p ON p."planId" = b."planId" AND p."billingCycle" <> b."billingCycle"
    WHERE NOT EXISTS (
      SELECT 1 FROM "subscription_plan_benefits" x
      WHERE x."planId" = b."planId" AND x."billingCycle" = p."billingCycle"
    );

    ALTER TABLE "subscription_plan_benefits" DROP COLUMN "quantityPerMonth";
  END IF;
END $$;

UPDATE "subscription_plan_benefits" SET "billingCycle" = 'MONTHLY' WHERE "billingCycle" IS NULL;
ALTER TABLE "subscription_plan_benefits" ALTER COLUMN "billingCycle" SET NOT NULL;

DROP INDEX IF EXISTS "subscription_plan_benefits_planId_idx";
CREATE INDEX IF NOT EXISTS "subscription_plan_benefits_planId_billingCycle_idx" ON "subscription_plan_benefits"("planId", "billingCycle");
