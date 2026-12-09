-- The artwork's own dimensions, measured once at upload.
ALTER TABLE "lab_letterheads" ADD COLUMN "artwork" JSONB;
