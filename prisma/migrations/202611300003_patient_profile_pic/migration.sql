-- Patient profile pictures (S3 key, nullable).
ALTER TABLE "patient_profiles" ADD COLUMN IF NOT EXISTS "profilePicUrl" TEXT;
