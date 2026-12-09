-- CreateIndex
CREATE INDEX "service_bookings_patientId_createdAt_idx" ON "service_bookings"("patientId", "createdAt");
