-- Website management: custom pages, revisions, redirects, daily stats and
-- site-wide SEO settings.
--
-- Purely additive. The back-relations added to users, locations and
-- nursing_services are virtual in Prisma - every foreign key lives on
-- custom_pages - so no existing table is altered by this migration.

-- CreateEnum
CREATE TYPE "PageType" AS ENUM ('SERVICE_LOCATION', 'SERVICE', 'LOCATION', 'INFORMATIONAL', 'LANDING', 'CUSTOM');

-- CreateEnum
CREATE TYPE "PageStatus" AS ENUM ('DRAFT', 'PENDING_REVIEW', 'SCHEDULED', 'PUBLISHED', 'TRASHED');

-- CreateEnum
CREATE TYPE "PageVisibility" AS ENUM ('PUBLIC', 'PRIVATE', 'PASSWORD');

-- CreateEnum
CREATE TYPE "RobotsDirective" AS ENUM ('INDEX_FOLLOW', 'INDEX_NOFOLLOW', 'NOINDEX_FOLLOW', 'NOINDEX_NOFOLLOW');

-- CreateEnum
CREATE TYPE "ChangeFrequency" AS ENUM ('ALWAYS', 'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY', 'NEVER');

-- CreateTable
CREATE TABLE "custom_pages" (
    "id" TEXT NOT NULL,
    "type" "PageType" NOT NULL DEFAULT 'SERVICE_LOCATION',
    "status" "PageStatus" NOT NULL DEFAULT 'DRAFT',
    "title" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "serviceId" TEXT,
    "locationId" TEXT,
    "shortDescription" TEXT,
    "mainDescription" TEXT,
    "blocks" JSONB NOT NULL DEFAULT '[]',
    "highlights" JSONB NOT NULL DEFAULT '[]',
    "benefits" JSONB NOT NULL DEFAULT '[]',
    "whatsIncluded" JSONB NOT NULL DEFAULT '[]',
    "faqs" JSONB NOT NULL DEFAULT '[]',
    "featuredImageUrl" TEXT,
    "featuredImageAlt" TEXT,
    "galleryImages" JSONB NOT NULL DEFAULT '[]',
    "videoUrl" TEXT,
    "priceAmount" DECIMAL(10,2),
    "priceNote" TEXT,
    "ctaText" TEXT DEFAULT 'Book Now',
    "ctaLink" TEXT,
    "showWhatsApp" BOOLEAN NOT NULL DEFAULT true,
    "seoTitle" TEXT,
    "metaDescription" TEXT,
    "focusKeyword" TEXT,
    "secondaryKeywords" JSONB NOT NULL DEFAULT '[]',
    "h2Titles" JSONB NOT NULL DEFAULT '[]',
    "h3Titles" JSONB NOT NULL DEFAULT '[]',
    "canonicalUrl" TEXT,
    "robots" "RobotsDirective" NOT NULL DEFAULT 'INDEX_FOLLOW',
    "includeInSitemap" BOOLEAN NOT NULL DEFAULT true,
    "sitemapPriority" DOUBLE PRECISION NOT NULL DEFAULT 0.8,
    "changeFrequency" "ChangeFrequency" NOT NULL DEFAULT 'WEEKLY',
    "schemaType" TEXT DEFAULT 'LocalBusiness',
    "schemaJson" JSONB,
    "ogTitle" TEXT,
    "ogDescription" TEXT,
    "ogImageUrl" TEXT,
    "seoScore" INTEGER NOT NULL DEFAULT 0,
    "seoIssues" JSONB NOT NULL DEFAULT '[]',
    "template" TEXT NOT NULL DEFAULT 'service-location',
    "headerStyle" TEXT NOT NULL DEFAULT 'default',
    "footerStyle" TEXT NOT NULL DEFAULT 'default',
    "showBreadcrumb" BOOLEAN NOT NULL DEFAULT true,
    "customCss" TEXT,
    "visibility" "PageVisibility" NOT NULL DEFAULT 'PUBLIC',
    "publishAt" TIMESTAMP(3),
    "publishedAt" TIMESTAMP(3),
    "trashedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "custom_pages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_revisions" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "label" TEXT,
    "snapshot" JSONB NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_redirects" (
    "id" TEXT NOT NULL,
    "fromPath" TEXT NOT NULL,
    "toPath" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL DEFAULT 301,
    "pageId" TEXT,
    "hits" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_redirects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_daily_stats" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "views" INTEGER NOT NULL DEFAULT 0,
    "uniqueVisitors" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "conversions" INTEGER NOT NULL DEFAULT 0,
    "avgTimeSeconds" INTEGER NOT NULL DEFAULT 0,
    "bounceRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "sources" JSONB NOT NULL DEFAULT '{}',
    "devices" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "page_daily_stats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "seo_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "siteName" TEXT NOT NULL DEFAULT 'Docnity',
    "siteUrl" TEXT NOT NULL DEFAULT 'https://docnity.in',
    "defaultTitleSuffix" TEXT DEFAULT '| Docnity',
    "defaultMetaDescription" TEXT,
    "defaultOgImageUrl" TEXT,
    "robotsTxt" TEXT,
    "googleVerification" TEXT,
    "bingVerification" TEXT,
    "gaMeasurementId" TEXT,
    "gscPropertyUrl" TEXT,
    "minIndexableScore" INTEGER NOT NULL DEFAULT 70,
    "minIndexableWords" INTEGER NOT NULL DEFAULT 600,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "seo_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "custom_pages_slug_key" ON "custom_pages"("slug");

-- CreateIndex
CREATE INDEX "custom_pages_status_publishAt_idx" ON "custom_pages"("status", "publishAt");

-- CreateIndex
CREATE INDEX "custom_pages_type_idx" ON "custom_pages"("type");

-- CreateIndex
CREATE INDEX "custom_pages_serviceId_idx" ON "custom_pages"("serviceId");

-- CreateIndex
CREATE INDEX "custom_pages_locationId_idx" ON "custom_pages"("locationId");

-- CreateIndex
CREATE INDEX "custom_pages_seoScore_idx" ON "custom_pages"("seoScore");

-- CreateIndex
CREATE INDEX "page_revisions_pageId_createdAt_idx" ON "page_revisions"("pageId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "page_redirects_fromPath_key" ON "page_redirects"("fromPath");

-- CreateIndex
CREATE INDEX "page_daily_stats_date_idx" ON "page_daily_stats"("date");

-- CreateIndex
CREATE UNIQUE INDEX "page_daily_stats_pageId_date_key" ON "page_daily_stats"("pageId", "date");

-- AddForeignKey
ALTER TABLE "custom_pages" ADD CONSTRAINT "custom_pages_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "nursing_services"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_pages" ADD CONSTRAINT "custom_pages_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "locations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_pages" ADD CONSTRAINT "custom_pages_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_revisions" ADD CONSTRAINT "page_revisions_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "custom_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_redirects" ADD CONSTRAINT "page_redirects_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "custom_pages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_daily_stats" ADD CONSTRAINT "page_daily_stats_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "custom_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
