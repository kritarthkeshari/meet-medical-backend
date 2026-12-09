-- Long-stay discounts move from one global list to each service's own rules.
CREATE TABLE "service_duration_discounts" (
    "id" TEXT NOT NULL,
    "nursingServiceId" TEXT NOT NULL,
    "minDays" INTEGER NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "label" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "service_duration_discounts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "service_duration_discounts_nursingServiceId_minDays_key"
    ON "service_duration_discounts"("nursingServiceId", "minDays");

ALTER TABLE "service_duration_discounts"
    ADD CONSTRAINT "service_duration_discounts_nursingServiceId_fkey"
    FOREIGN KEY ("nursingServiceId") REFERENCES "nursing_services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Carry the existing rules over, so no service quietly loses a discount it was
-- already giving. A rule written for a service type beats the catch-all at the
-- same threshold, which is how the old lookup resolved them.
INSERT INTO "service_duration_discounts" ("id", "nursingServiceId", "minDays", "amount", "label", "isActive", "createdAt", "updatedAt")
SELECT DISTINCT ON (s."id", d."minDays")
    gen_random_uuid()::text,
    s."id",
    d."minDays",
    d."amount",
    d."label",
    d."isActive",
    NOW(),
    NOW()
FROM "nursing_services" s
JOIN "duration_discounts" d
    ON d."serviceType" IS NULL
    OR d."serviceType"::text = CASE
        WHEN UPPER(s."type") = 'PHYSIOTHERAPY' THEN 'PHYSIOTHERAPY'
        WHEN UPPER(s."type") = 'CARETAKER' THEN 'CARETAKER'
        ELSE 'NURSE_VISIT'
    END
ORDER BY s."id", d."minDays", (d."serviceType" IS NOT NULL) DESC;

DROP TABLE "duration_discounts";
