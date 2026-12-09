-- The patient's preferred provider gender for a booking (MALE / FEMALE); null = any.
ALTER TABLE "service_bookings" ADD COLUMN IF NOT EXISTS "staffGenderPreference" TEXT;
