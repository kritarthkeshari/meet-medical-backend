import { Router } from 'express';
import * as controller from './website.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import {
  analyticsSchema,
  bulkActionSchema,
  createPageSchema,
  listPagesSchema,
  pageIdSchema,
  previewScoreSchema,
  recordViewSchema,
  restoreRevisionSchema,
  scheduleSchema,
  seoSettingsSchema,
  pageDefaultsSchema,
  footerLinksSchema,
  serviceContentSchema,
  linkOptionsSchema,
  slugCheckSchema,
  suggestSchema,
  updatePageSchema,
} from './website.schema';

const router = Router();

// ─── Public ──────────────────────────────────────────────────────────────────
//
// Unauthenticated on purpose: these are what the website itself calls while
// server-rendering, and a crawler has no session. They expose only published,
// public pages — see getPublicPage.

router.get('/public/sitemap', controller.getSitemap);
router.get('/public/robots.txt', controller.getRobots);
router.post('/public/view', validate(recordViewSchema), controller.recordView);
router.get('/public/footer-links', controller.getFooterLinks);
router.get('/public/pages/by-id/:id', validate(pageIdSchema), controller.getPublicPageById);
router.get('/public/pages/:slug', controller.getPublicPage);

// ─── Admin ───────────────────────────────────────────────────────────────────

router.use(authenticate, restrictTo('ADMIN'));

router.get('/pages', validate(listPagesSchema), controller.listPages);
router.post('/pages', validate(createPageSchema), controller.createPage);

// Before /pages/:id, or "slug-check" would be read as an id.
router.get('/pages/slug-check', validate(slugCheckSchema), controller.checkSlug);
router.get('/pages/suggest', validate(suggestSchema), controller.suggestFields);
router.get('/pages/link-options', validate(linkOptionsSchema), controller.getLinkOptions);
router.get('/pickers', controller.getPickerOptions);
router.get('/services/:id/content', validate(serviceContentSchema), controller.getServiceContent);
router.post('/pages/preview-score', validate(previewScoreSchema), controller.previewScore);
router.post('/pages/bulk', validate(bulkActionSchema), controller.bulkAction);

router.get('/pages/:id', validate(pageIdSchema), controller.getPage);
router.patch('/pages/:id', validate(updatePageSchema), controller.updatePage);
router.delete('/pages/:id', validate(pageIdSchema), controller.trashPage);

router.post('/pages/:id/publish', validate(pageIdSchema), controller.publishPage);
router.post('/pages/:id/schedule', validate(scheduleSchema), controller.schedulePage);
router.post('/pages/:id/unpublish', validate(pageIdSchema), controller.unpublishPage);
router.post('/pages/:id/restore', validate(pageIdSchema), controller.restorePage);
router.post('/pages/:id/duplicate', validate(pageIdSchema), controller.duplicatePage);
router.delete('/pages/:id/permanent', validate(pageIdSchema), controller.purgePage);

router.get('/pages/:id/revisions', validate(pageIdSchema), controller.listRevisions);
router.post(
  '/pages/:id/revisions/:revisionId/restore',
  validate(restoreRevisionSchema),
  controller.restoreRevision,
);

router.get('/pages/:id/analytics', validate(analyticsSchema), controller.getPageAnalytics);

router.get('/sitemap-overview', controller.getSitemapOverview);
router.get('/redirects', controller.listRedirects);
router.get('/seo-settings', controller.getSeoSettings);
router.patch('/seo-settings', validate(seoSettingsSchema), controller.updateSeoSettings);
// Default text for every custom page's fixed sections, and the contact numbers.
router.get('/page-defaults', controller.getPageDefaults);
router.patch('/page-defaults', validate(pageDefaultsSchema), controller.updatePageDefaults);
router.get('/footer-links', controller.getFooterLinks);
router.put('/footer-links', validate(footerLinksSchema), controller.updateFooterLinks);

export default router;
