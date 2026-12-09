-- Zones can be a Location Management area; pricing gets a strike-through
-- price and a flat Docnity commission in place of the doctor share percent.
ALTER TABLE "instant_visit_zones" ADD COLUMN "locationId" TEXT;
ALTER TABLE "instant_visit_zones" ADD COLUMN "strikePrice" DECIMAL(10,2);
ALTER TABLE "instant_visit_zones" ADD COLUMN "platformCommission" DECIMAL(10,2) NOT NULL DEFAULT 0.00;
-- Existing zones keep the same split: Docnity's old percentage of the base
-- fee becomes its flat commission, in whole rupees.
UPDATE "instant_visit_zones" SET "platformCommission" = ROUND("baseFee" * (100 - "doctorSharePercent") / 100);
ALTER TABLE "instant_visit_zones" DROP COLUMN "doctorSharePercent";

-- CreateIndex
CREATE UNIQUE INDEX "instant_visit_zones_locationId_key" ON "instant_visit_zones"("locationId");

-- AddForeignKey
ALTER TABLE "instant_visit_zones" ADD CONSTRAINT "instant_visit_zones_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "locations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
