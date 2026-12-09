import { NextFunction, Request, Response } from 'express';
import { PageType } from '@prisma/client';
import * as website from './website.service';
import { PageListFilters } from './website.types';

/** Admin: the Custom Pages table, its filters and the stat cards above it. */
export const listPages = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.listPages(req.query as unknown as PageListFilters);
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

export const getPage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = await website.getPage(req.params.id);
    res.status(200).json({ status: 'success', data: { page } });
  } catch (error) {
    next(error);
  }
};

export const createPage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { page, report } = await website.createPage(req.body, req.user?.id);
    res.status(201).json({ status: 'success', data: { page, seo: report } });
  } catch (error) {
    next(error);
  }
};

export const updatePage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { page, report } = await website.updatePage(req.params.id, req.body, req.user?.id);
    res.status(200).json({ status: 'success', data: { page, seo: report } });
  } catch (error) {
    next(error);
  }
};

export const publishPage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = await website.publishPage(req.params.id, req.user?.id);
    res.status(200).json({ status: 'success', data: { page } });
  } catch (error) {
    next(error);
  }
};

export const schedulePage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = await website.schedulePage(req.params.id, req.body.publishAt, req.user?.id);
    res.status(200).json({ status: 'success', data: { page } });
  } catch (error) {
    next(error);
  }
};

export const unpublishPage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = await website.unpublishPage(req.params.id, req.user?.id);
    res.status(200).json({ status: 'success', data: { page } });
  } catch (error) {
    next(error);
  }
};

export const trashPage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = await website.trashPage(req.params.id, req.user?.id);
    res.status(200).json({ status: 'success', data: { page } });
  } catch (error) {
    next(error);
  }
};

export const restorePage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = await website.restorePage(req.params.id, req.user?.id);
    res.status(200).json({ status: 'success', data: { page } });
  } catch (error) {
    next(error);
  }
};

export const purgePage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.purgePage(req.params.id);
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

export const duplicatePage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = await website.duplicatePage(req.params.id, req.user?.id);
    res.status(201).json({ status: 'success', data: { page } });
  } catch (error) {
    next(error);
  }
};

export const bulkAction = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.bulkAction(req.body.ids, req.body.action, req.user?.id);
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

export const checkSlug = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.isSlugAvailable(
      String(req.query.slug),
      req.query.excludeId ? String(req.query.excludeId) : undefined,
    );
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

/** Everything already written against one service, ready to drop into a page. */
export const getServiceContent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.getServiceContent(String(req.params.id));
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

/** Admin: pages that can be chosen for another page's "Explore More" strip. */
export const getLinkOptions = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.getLinkOptions({
      search: req.query.search ? String(req.query.search) : undefined,
      excludeId: req.query.excludeId ? String(req.query.excludeId) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      ids: req.query.ids ? String(req.query.ids).split(',').map((id) => id.trim()) : undefined,
    });
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

/** Admin: what the sitemap holds, and which published pages it leaves out. */
export const getSitemapOverview = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.getSitemapOverview();
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

/** The service and location pickers on step 1 of the wizard. */
export const getPickerOptions = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.getPickerOptions();
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

/** Step 1 of the wizard: the auto-generated title, slug and meta. */
export const suggestFields = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.suggestPageFields({
      type: (req.query.type as PageType) ?? PageType.SERVICE_LOCATION,
      serviceId: req.query.serviceId ? String(req.query.serviceId) : null,
      locationId: req.query.locationId ? String(req.query.locationId) : null,
      pageId: req.query.pageId ? String(req.query.pageId) : null,
      locationIds: Array.isArray(req.query.locationIds)
        ? (req.query.locationIds as string[])
        : req.query.locationIds
          ? String(req.query.locationIds).split(',').map((id) => id.trim()).filter(Boolean)
          : null,
    });
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

/**
 * Scores an unsaved draft.
 *
 * This is what keeps the wizard's SEO panel honest: the number it shows comes
 * from the same function that will run on save, not from a second
 * implementation in the browser that can drift away from it.
 */
export const previewScore = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.previewScore(req.body);
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

export const listRevisions = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const revisions = await website.listRevisions(req.params.id);
    res.status(200).json({ status: 'success', data: { revisions } });
  } catch (error) {
    next(error);
  }
};

export const restoreRevision = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = await website.restoreRevision(
      req.params.id,
      req.params.revisionId,
      req.user?.id,
    );
    res.status(200).json({ status: 'success', data: { page } });
  } catch (error) {
    next(error);
  }
};

export const getPageAnalytics = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await website.getPageAnalytics(
      req.params.id,
      req.query.from ? new Date(String(req.query.from)) : undefined,
      req.query.to ? new Date(String(req.query.to)) : undefined,
    );
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

export const listRedirects = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const redirects = await website.listRedirects();
    res.status(200).json({ status: 'success', data: { redirects } });
  } catch (error) {
    next(error);
  }
};

export const getSeoSettings = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const settings = await website.getSeoSettings();
    res.status(200).json({ status: 'success', data: { settings } });
  } catch (error) {
    next(error);
  }
};

export const getPageDefaults = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(200).json({ status: 'success', data: await website.getPageDefaults() });
  } catch (error) {
    next(error);
  }
};

export const updatePageDefaults = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(200).json({ status: 'success', data: await website.updatePageDefaults(req.body) });
  } catch (error) {
    next(error);
  }
};

export const getFooterLinks = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [links, configured] = await Promise.all([website.getFooterLinks(), website.footerLinksConfigured()]);
    res.status(200).json({ status: 'success', data: { links, configured } });
  } catch (error) { next(error); }
};

export const updateFooterLinks = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(200).json({ status: 'success', data: { links: await website.updateFooterLinks(req.body.links) } });
  } catch (error) { next(error); }
};

export const updateSeoSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const settings = await website.updateSeoSettings(req.body);
    res.status(200).json({ status: 'success', data: { settings } });
  } catch (error) {
    next(error);
  }
};

// ─── Public ──────────────────────────────────────────────────────────────────

/**
 * The page the site renders.
 *
 * A slug that has moved answers 200 with `{ redirect }` rather than an HTTP
 * redirect of its own: the Next.js route is the thing that owns the response to
 * the browser, and it needs to issue the 301 itself for the crawler to follow.
 */
export const getPublicPage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await website.getPublicPage(req.params.slug);
    if ('redirectTo' in result) {
      res.status(200).json({
        status: 'success',
        data: { redirect: { to: result.redirectTo, statusCode: result.statusCode } },
      });
      return;
    }
    res.status(200).json({ status: 'success', data: { page: result.page } });
  } catch (error) {
    next(error);
  }
};

export const getPublicPageById = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await website.getPublicPageById(req.params.id);
    if ('redirectTo' in result) {
      res.status(200).json({ status: 'success', data: { redirect: { to: result.redirectTo, statusCode: result.statusCode } } });
      return;
    }
    res.status(200).json({ status: 'success', data: { page: result.page } });
  } catch (error) { next(error); }
};

export const getSitemap = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const entries = await website.getSitemapEntries();
    res.status(200).json({ status: 'success', data: { entries } });
  } catch (error) {
    next(error);
  }
};

/** Serves robots.txt as text, so it can be proxied straight through. */
export const getRobots = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const body = await website.getRobotsTxt();
    res.type('text/plain').status(200).send(body);
  } catch (error) {
    next(error);
  }
};

export const recordView = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Fire-and-forget: a analytics write must never delay or fail a page view.
    void website
      .recordView(req.body.slug, {
        unique: req.body.unique,
        source: req.body.source,
        device: req.body.device,
        ip: req.ip,
      })
      .catch(() => undefined);
    res.status(202).json({ status: 'success' });
  } catch (error) {
    next(error);
  }
};
