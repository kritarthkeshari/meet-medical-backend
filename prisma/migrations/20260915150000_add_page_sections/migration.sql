-- Editable text for custom pages' fixed sections: per page, and site-wide defaults with contact numbers.
ALTER TABLE "custom_pages" ADD COLUMN IF NOT EXISTS "sections" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "seo_settings" ADD COLUMN IF NOT EXISTS "contactPhone" TEXT;
ALTER TABLE "seo_settings" ADD COLUMN IF NOT EXISTS "whatsappNumber" TEXT;
ALTER TABLE "seo_settings" ADD COLUMN IF NOT EXISTS "pageDefaults" JSONB NOT NULL DEFAULT '{}';
