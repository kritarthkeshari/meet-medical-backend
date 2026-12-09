import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// Run through scripts/test-custom-pages.mjs, which supplies a throwaway database.
// Routes, validation, auth, Prisma and Postgres are all real.
jest.mock('../../src/utils/logger', () => ({ __esModule: true, logAudit: jest.fn(), default: {
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), http: jest.fn(),
} }));
jest.mock('../../src/utils/redis', () => ({ __esModule: true, isRedisReady: () => false, default: {
  on: jest.fn(), get: jest.fn(async () => null), set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1),
  setex: jest.fn(async () => 'OK'), expire: jest.fn(async () => 1), incr: jest.fn(async () => 1),
  status: 'end', quit: jest.fn(), disconnect: jest.fn(),
} }));

import prisma from '../../src/utils/prisma';
import config from '../../src/config';
import { errorHandler } from '../../src/middleware/error.middleware';
import { adminSessionBinding } from '../../src/utils/admin-session';
import websiteRoutes from '../../src/modules/website/website.routes';
import { applyIntentRepair, planIntentRepair, type PageFinding } from '../../src/modules/website/index-intent-repair';

if (process.env.CUSTOM_PAGES_REAL_DB !== '1' || !/127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run: this suite writes, and needs the isolated database from scripts/test-custom-pages.mjs.');
}

const app = express();
app.use(express.json());
app.use('/website', websiteRoutes);
app.use(errorHandler);

const SERVICE = (name: string) => ({ name, type: 'QUICK' }) as never;

let auth = '';
let seq = 0;
const unique = (prefix: string) => `${prefix} ${Date.now()} ${++seq}`;
const api = {
  create: (body: object) => request(app).post('/website/pages').set('Authorization', auth).send(body),
  patch: (id: string, body: object) => request(app).patch(`/website/pages/${id}`).set('Authorization', auth).send(body),
  get: (id: string) => request(app).get(`/website/pages/${id}`).set('Authorization', auth),
  publish: (id: string) => request(app).post(`/website/pages/${id}/publish`).set('Authorization', auth),
  suggest: (query: object) => request(app).get('/website/pages/suggest').set('Authorization', auth).query(query),
};

/** A page as the wizard's own round trip would send it: the whole draft. */
async function reloadAndResend(id: string, changes: object = {}) {
  const { body } = await api.get(id);
  const { page } = body.data;
  return api.patch(id, {
    title: page.title, slug: page.slug, type: page.type, status: page.status,
    mainDescription: page.mainDescription, shortDescription: page.shortDescription,
    canonicalUrl: page.canonicalUrl, ...changes,
  });
}

beforeAll(async () => {
  const user = await prisma.user.create({
    data: { name: 'Pages Admin', phone: `+9196${String(Date.now()).slice(-8)}`, role: 'ADMIN', status: 'ACTIVE' },
  });
  auth = `Bearer ${jwt.sign({ userId: user.id, phone: user.phone, role: 'ADMIN', adminSession: adminSessionBinding(user) }, config.JWT_SECRET)}`;
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('slug survives edits', () => {
  it('keeps the admin\'s slug through repeated saves', async () => {
    const created = await api.create({ type: 'CUSTOM', title: unique('Caretaker Services'), slug: 'caretaker-services-in-mumbai' });
    expect(created.status).toBe(201);
    const { id, slug } = created.body.data.page;
    expect(slug).toBe('caretaker-services-in-mumbai');

    for (let i = 0; i < 3; i++) {
      const saved = await reloadAndResend(id, { mainDescription: `Revision ${i}` });
      expect(saved.status).toBe(200);
      expect(saved.body.data.page.slug).toBe(slug);
    }
    expect((await api.get(id)).body.data.page.slug).toBe(slug);
  });

  it.each([[undefined], [''], ['   '], ['///']])('treats a slug of %j as "keep it"', async (value) => {
    const created = await api.create({ type: 'CUSTOM', title: unique('Keep Me') });
    const { id, slug } = created.body.data.page;
    const saved = await api.patch(id, { slug: value, shortDescription: 'x' });
    expect(saved.status).toBe(200);
    expect(saved.body.data.page.slug).toBe(slug);
  });

  it('survives publishing and editing after publishing', async () => {
    const created = await api.create({ type: 'CUSTOM', title: unique('Live Page'), slug: `live-${Date.now()}` });
    const { id, slug } = created.body.data.page;
    await api.publish(id).expect(200);
    expect((await api.get(id)).body.data.page.slug).toBe(slug);

    const saved = await reloadAndResend(id, { mainDescription: 'Edited while live' });
    expect(saved.body.data.page.slug).toBe(slug);
    expect(await prisma.pageRedirect.count({ where: { fromPath: slug } })).toBe(0);
  });

  it('does not suggest a new URL for a page because of its own row', async () => {
    const name = unique('Injection');
    const service = await prisma.nursingService.create({ data: SERVICE(name) });
    const fields = (await api.suggest({ type: 'SERVICE', serviceId: service.id })).body.data;
    const created = await api.create({ type: 'SERVICE', serviceId: service.id, title: fields.title, slug: fields.slug });
    const { id, slug } = created.body.data.page;
    expect(slug).toBe(fields.slug);

    // Its own row must not read as a clash: that is the -2 an edit used to get.
    const forEdit = await api.suggest({ type: 'SERVICE', serviceId: service.id, pageId: id });
    expect(forEdit.body.data.slug).toBe(slug);
    // Another page asking for the same name is a real clash.
    const forOther = await api.suggest({ type: 'SERVICE', serviceId: service.id });
    expect(forOther.body.data.slug).toBe(`${slug}-2`);
  });

  it('suggests nothing when there is no service or location to build from', async () => {
    const blank = await api.suggest({ type: 'CUSTOM' });
    expect(blank.status).toBe(200);
    expect(blank.body.data).toMatchObject({ slug: '', title: '', canonicalUrl: '', seoTitle: '' });
  });

  it('creating untitled pages never mints new-page-N', async () => {
    const first = await api.create({ type: 'CUSTOM' });
    expect(first.status).toBe(201);
    expect(first.body.data.page.slug).not.toMatch(/^new-page/);
    expect(first.body.data.page.title).toBe('Untitled page');
  });

  it('still lets an admin rename deliberately, with a 301 from the old URL', async () => {
    const stamp = Date.now();
    const created = await api.create({ type: 'CUSTOM', title: unique('Rename'), slug: `before-${stamp}` });
    const { id, canonicalUrl } = created.body.data.page;
    await api.publish(id).expect(200);

    const saved = await api.patch(id, { slug: `after-${stamp}`, canonicalUrl });
    expect(saved.body.data.page.slug).toBe(`after-${stamp}`);
    expect(saved.body.data.page.canonicalUrl.endsWith(`/after-${stamp}`)).toBe(true);
    const redirect = await prisma.pageRedirect.findUnique({ where: { fromPath: `before-${stamp}` } });
    expect(redirect?.toPath).toBe(`after-${stamp}`);

    const old = await request(app).get(`/website/public/pages/before-${stamp}`);
    expect(old.body.data.redirect.to).toBe(`/after-${stamp}`);
  });

  it('renaming back removes the redirect that would loop', async () => {
    const stamp = Date.now();
    const created = await api.create({ type: 'CUSTOM', title: unique('Back'), slug: `one-${stamp}` });
    const { id } = created.body.data.page;
    await api.publish(id).expect(200);
    await api.patch(id, { slug: `two-${stamp}` }).expect(200);
    await api.patch(id, { slug: `one-${stamp}` }).expect(200);

    expect(await prisma.pageRedirect.findUnique({ where: { fromPath: `one-${stamp}` } })).toBeNull();
    const fromTwo = await prisma.pageRedirect.findUnique({ where: { fromPath: `two-${stamp}` } });
    expect(fromTwo?.toPath).toBe(`one-${stamp}`);
    const live = await request(app).get(`/website/public/pages/one-${stamp}`);
    expect(live.body.data.page.slug).toBe(`one-${stamp}`);
  });

  it('a hand-set canonical is left alone when the slug moves', async () => {
    const stamp = Date.now();
    const created = await api.create({
      type: 'CUSTOM', title: unique('Canon'), slug: `canon-${stamp}`, canonicalUrl: 'https://example.com/elsewhere',
    });
    const saved = await api.patch(created.body.data.page.id, { slug: `canon-moved-${stamp}` });
    expect(saved.body.data.page.canonicalUrl).toBe('https://example.com/elsewhere');
  });
});

describe('saving a draft', () => {
  it('saves a brand-new service+location page with only a title', async () => {
    const created = await api.create({ type: 'SERVICE_LOCATION', status: 'DRAFT', title: unique('Unfinished') });
    expect(created.status).toBe(201);
    expect(created.body.data.page.status).toBe('DRAFT');
  });

  it('still refuses to create that page already published', async () => {
    const res = await api.create({ type: 'SERVICE_LOCATION', status: 'PUBLISHED', title: unique('Too Soon') });
    expect(res.status).toBe(400);
  });

  it('refuses to publish that draft until it has its service and area', async () => {
    const created = await api.create({ type: 'SERVICE_LOCATION', title: unique('Gate') });
    const res = await api.publish(created.body.data.page.id);
    expect(res.status).toBe(400);
    expect((await api.get(created.body.data.page.id)).body.data.page.status).toBe('DRAFT');
  });

  it('accepts half-written FAQ rows and keeps them for the editor', async () => {
    const created = await api.create({ type: 'CUSTOM', title: unique('Faq') });
    const { id } = created.body.data.page;
    const faqs = [
      { question: 'A complete one?', answer: 'Yes.' },
      { question: 'Still typing', answer: '' },
      { question: '', answer: '' },
    ];
    const saved = await api.patch(id, { faqs });
    expect(saved.status).toBe(200);
    expect((await api.get(id)).body.data.page.faqs).toEqual(faqs);
  });

  it('reloads every field it was given, and stays a draft', async () => {
    const content = {
      type: 'CUSTOM', status: 'DRAFT', title: unique('Full Draft'),
      shortDescription: 'Short copy', mainDescription: '## Heading\n\nThe main description.',
      thumbnailUrl: 'website/thumb.jpg', featuredImageUrl: 'website/hero.jpg', featuredImageAlt: 'Alt',
      highlights: ['One'], benefits: ['Two'], whatsIncluded: ['Three'],
      blocks: [{ id: 'b1', type: 'TEXT', enabled: true, props: { heading: 'H', body: 'B' } }],
      sections: { about: { visible: false } },
      priceAmount: 499, priceNote: 'per visit', ctaText: 'Book', ctaLink: '/booking',
    };
    const created = await api.create(content);
    expect(created.status).toBe(201);
    const { id } = created.body.data.page;

    const { page } = (await api.get(id)).body.data;
    expect(page).toMatchObject({ ...content, priceAmount: 499 });

    await api.patch(id, { mainDescription: 'Changed' }).expect(200);
    const after = (await api.get(id)).body.data.page;
    expect(after.mainDescription).toBe('Changed');
    expect(after.status).toBe('DRAFT');
    expect(after.thumbnailUrl).toBe('website/thumb.jpg');
  });

  it('a draft is not served publicly, and appears once published', async () => {
    const slug = `draft-${Date.now()}`;
    const created = await api.create({ type: 'CUSTOM', title: unique('Hidden'), slug, mainDescription: 'Body copy' });
    expect((await request(app).get(`/website/public/pages/${slug}`)).status).toBe(404);

    await api.publish(created.body.data.page.id).expect(200);
    const live = await request(app).get(`/website/public/pages/${slug}`);
    expect(live.status).toBe(200);
    expect(live.body.data.page.mainDescription).toBe('Body copy');
  });

  it('leaves half-written FAQs off the public page and out of the schema', async () => {
    const slug = `faq-public-${Date.now()}`;
    const created = await api.create({
      type: 'CUSTOM', title: unique('Faq Public'), slug,
      faqs: [{ question: 'Done?', answer: 'Yes.' }, { question: 'Not done', answer: '' }],
    });
    await api.publish(created.body.data.page.id).expect(200);
    const { page } = (await request(app).get(`/website/public/pages/${slug}`)).body.data;
    expect(page.faqs).toEqual([{ question: 'Done?', answer: 'Yes.' }]);
    expect(JSON.stringify(page.schemaJson)).not.toContain('Not done');
  });
});

describe('search indexing survives the editor round trip', () => {
  /**
   * Keep in step with pageToDraft in the frontend's PageWizard.tsx: this is what
   * the editor reads off a saved page and posts back on its next save, so the
   * robots and sitemap fields here are the ones the latch depends on.
   */
  const editorDraft = (page: Record<string, any>) => ({
    type: page.type, status: page.status, title: page.title, slug: page.slug, serviceId: page.serviceId,
    locationIds: page.locationIds ?? (page.locationId ? [page.locationId] : []),
    relatedPageIds: page.relatedPageIds ?? [], relatedHeading: page.relatedHeading ?? null,
    relatedAutoFill: page.relatedAutoFill ?? true,
    shortDescription: page.shortDescription ?? '', mainDescription: page.mainDescription ?? '',
    blocks: page.blocks ?? [], highlights: page.highlights ?? [], benefits: page.benefits ?? [],
    whatsIncluded: page.whatsIncluded ?? [], faqs: page.faqs ?? [],
    featuredImageUrl: page.featuredImageUrl, featuredImageAlt: page.featuredImageAlt, thumbnailUrl: page.thumbnailUrl,
    galleryImages: page.galleryImages ?? [], videoUrl: page.videoUrl,
    priceAmount: page.priceAmount, priceNote: page.priceNote, ctaText: page.ctaText, ctaLink: page.ctaLink,
    showWhatsApp: page.showWhatsApp, sections: page.sections ?? {},
    seoTitle: page.seoTitle ?? '', metaDescription: page.metaDescription ?? '', focusKeyword: page.focusKeyword ?? '',
    secondaryKeywords: page.secondaryKeywords ?? [], h2Titles: page.h2Titles ?? [], h3Titles: page.h3Titles ?? [],
    canonicalUrl: page.canonicalUrl ?? '',
    robots: page.robotsIntent,
    includeInSitemap: page.sitemapIntent,
    sitemapPriority: page.sitemapPriority, changeFrequency: page.changeFrequency, schemaType: page.schemaType,
    ogTitle: page.ogTitle, ogDescription: page.ogDescription, ogImageUrl: page.ogImageUrl,
    template: page.template, headerStyle: page.headerStyle, footerStyle: page.footerStyle,
    showBreadcrumb: page.showBreadcrumb, customCss: page.customCss, visibility: page.visibility,
  });

  /** Reloads the page as the editor does, then saves the draft it would hold. */
  async function saveThroughEditor(id: string, changes: object = {}) {
    const { page } = (await api.get(id).expect(200)).body.data;
    return (await api.patch(id, { ...editorDraft(page), ...changes }).expect(200)).body.data;
  }

  // Clears every blocking check and the default score threshold of 70.
  const FINISHED_CONTENT = {
    seoTitle: 'Home nursing care for families in Mumbai',
    metaDescription: 'Qualified nurses visit your home for wound care, injections and recovery support, with visits arranged around your family routine.',
    mainDescription: Array.from({ length: 700 }, (_, i) => `careword${i}`).join(' '),
    h2Titles: ['What is included', 'How visits work', 'Who it is for'],
    schemaType: 'LocalBusiness',
  };

  it('brings a page tightened while thin back into the index once its content is fixed', async () => {
    const created = await api.create({ type: 'CUSTOM', title: unique('Stub Then Finished') });
    const { id } = created.body.data.page;
    expect(created.body.data.page).toMatchObject({
      robots: 'NOINDEX_FOLLOW', includeInSitemap: false,
      robotsIntent: 'INDEX_FOLLOW', sitemapIntent: true,
    });

    // The wizard saves between steps, so a stub page goes round more than once.
    await saveThroughEditor(id, { shortDescription: 'Still a stub' });
    const stillThin = await saveThroughEditor(id);
    expect(stillThin.page).toMatchObject({
      robots: 'NOINDEX_FOLLOW', includeInSitemap: false,
      robotsIntent: 'INDEX_FOLLOW', sitemapIntent: true,
    });

    const fixed = await saveThroughEditor(id, FINISHED_CONTENT);
    expect(fixed.seo.indexable).toBe(true);
    expect(fixed.page).toMatchObject({ robots: 'INDEX_FOLLOW', includeInSitemap: true });

    // Saving again changes nothing, and neither does publishing.
    expect((await saveThroughEditor(id)).page).toMatchObject({ robots: 'INDEX_FOLLOW', includeInSitemap: true });
    await api.publish(id).expect(200);
    expect((await api.get(id)).body.data.page).toMatchObject({ robots: 'INDEX_FOLLOW', includeInSitemap: true });
  });

  it('honours an explicit no-index through saves and fixed content, until the admin lifts it', async () => {
    const created = await api.create({ type: 'CUSTOM', title: unique('Hidden On Purpose'), robots: 'NOINDEX_NOFOLLOW' });
    const { id } = created.body.data.page;

    await saveThroughEditor(id);
    const fixed = await saveThroughEditor(id, FINISHED_CONTENT);
    expect(fixed.seo.indexable).toBe(true);
    expect(fixed.page).toMatchObject({ robots: 'NOINDEX_NOFOLLOW', robotsIntent: 'NOINDEX_NOFOLLOW' });
    expect((await saveThroughEditor(id)).page.robots).toBe('NOINDEX_NOFOLLOW');

    // The editor's dropdown is the way back.
    const lifted = await saveThroughEditor(id, { robots: 'INDEX_FOLLOW' });
    expect(lifted.page).toMatchObject({ robots: 'INDEX_FOLLOW', robotsIntent: 'INDEX_FOLLOW' });
  });

  it('honours a no-index an admin sets on a page that was already indexable', async () => {
    const { id } = (await api.create({ type: 'CUSTOM', title: unique('Later Hidden'), ...FINISHED_CONTENT })).body.data.page;
    expect((await saveThroughEditor(id)).page.robots).toBe('INDEX_FOLLOW');

    const hidden = await saveThroughEditor(id, { robots: 'NOINDEX_FOLLOW' });
    expect(hidden.page.robots).toBe('NOINDEX_FOLLOW');
    expect((await saveThroughEditor(id)).page.robots).toBe('NOINDEX_FOLLOW');
  });

  it('keeps a page the admin took out of the sitemap out of it, but still indexes it', async () => {
    const { id } = (await api.create({ type: 'CUSTOM', title: unique('No Sitemap'), includeInSitemap: false })).body.data.page;

    const fixed = await saveThroughEditor(id, FINISHED_CONTENT);
    expect(fixed.seo.indexable).toBe(true);
    expect(fixed.page).toMatchObject({ robots: 'INDEX_FOLLOW', includeInSitemap: false, sitemapIntent: false });

    const restored = await saveThroughEditor(id, { includeInSitemap: true });
    expect(restored.page).toMatchObject({ includeInSitemap: true, sitemapIntent: true });
  });
});

describe('repairing pages the old editor latched', () => {
  // What the editor sent before it read the intent columns: the effective values.
  async function saveThroughOldEditor(id: string, changes: object = {}) {
    const { page } = (await api.get(id).expect(200)).body.data;
    return (await api.patch(id, {
      title: page.title, slug: page.slug, type: page.type, status: page.status,
      mainDescription: page.mainDescription, robots: page.robots, includeInSitemap: page.includeInSitemap,
      ...changes,
    }).expect(200)).body.data;
  }

  const FINISHED = {
    seoTitle: 'Home nursing care for families in Mumbai',
    metaDescription: 'Qualified nurses visit your home for wound care, injections and recovery support, with visits arranged around your family routine.',
    h2Titles: ['What is included', 'How visits work', 'Who it is for'],
    schemaType: 'LocalBusiness',
  };
  const body = (seed: string) => Array.from({ length: 700 }, (_, i) => `${seed}${i}`).join(' ');
  const finished = (seed: string) => ({ ...FINISHED, mainDescription: body(seed) });

  const verdictOf = (plan: PageFinding[], id: string) => plan.find((f) => f.id === id);

  /** Rewrites a page's history as if it had been edited before the intent columns existed. */
  async function givePreMigrationHistory(
    id: string,
    steps: { robots: string; includeInSitemap: boolean; seoScore: number; blocked: boolean }[],
  ) {
    await prisma.pageRevision.deleteMany({ where: { pageId: id } });
    const base = new Date('2026-08-01T00:00:00Z').getTime();
    await prisma.customPage.update({ where: { id }, data: { createdAt: new Date(base - 86_400_000) } });
    for (const [i, s] of steps.entries()) {
      await prisma.pageRevision.create({ data: {
        pageId: id, createdAt: new Date(base + i * 3_600_000),
        snapshot: {
          id, slug: `pre-${i}`, title: 'Old page', robots: s.robots, includeInSitemap: s.includeInSitemap, seoScore: s.seoScore,
          seoIssues: s.blocked ? [{ id: 'contentLength', state: 'FAIL', blocksIndexing: true }] : [],
        },
      } });
    }
  }

  it('repairs a page latched through the editor, and leaves admins\' own choices alone', async () => {
    // Latched: thin when saved, then finished, still held back.
    const latched = (await api.create({ type: 'CUSTOM', title: unique('Latched') })).body.data.page.id;
    await saveThroughOldEditor(latched);
    const stuck = await saveThroughOldEditor(latched, finished('latch'));
    expect(stuck.seo.indexable).toBe(true);
    expect(stuck.page).toMatchObject({
      robots: 'NOINDEX_FOLLOW', includeInSitemap: false, robotsIntent: 'NOINDEX_FOLLOW', sitemapIntent: false,
    });

    // Chosen: an admin picked no-index on a page that was passing.
    const hidden = (await api.create({ type: 'CUSTOM', title: unique('Chosen'), ...finished('chosen') })).body.data.page.id;
    await saveThroughOldEditor(hidden, { robots: 'NOINDEX_FOLLOW' });
    await saveThroughOldEditor(hidden);

    // Chosen: NOINDEX_NOFOLLOW is never the scorer's doing, even on a thin page.
    const nofollow = (await api.create({ type: 'CUSTOM', title: unique('Nofollow') })).body.data.page.id;
    await saveThroughOldEditor(nofollow, { robots: 'NOINDEX_NOFOLLOW' });

    // Chosen: created hidden.
    const createdHidden = (await api.create({
      type: 'CUSTOM', title: unique('Born Hidden'), robots: 'NOINDEX_FOLLOW', ...finished('born'),
    })).body.data.page.id;

    // A copy made of the latched page inherits the latch.
    const dup = await request(app).post(`/website/pages/${latched}/duplicate`).set('Authorization', auth);
    expect(dup.status).toBeLessThan(300);
    const copyId = (dup.body.data.page ?? dup.body.data).id;

    const plan = await planIntentRepair();
    expect(verdictOf(plan, latched)).toMatchObject({
      robots: { verdict: 'latched', restoreTo: 'INDEX_FOLLOW' },
      sitemap: { verdict: 'latched', restoreTo: true },
    });
    expect(verdictOf(plan, hidden)?.robots?.verdict).toBe('chosen');
    expect(verdictOf(plan, hidden)?.sitemap).toBeUndefined();
    expect(verdictOf(plan, nofollow)?.robots?.verdict).toBe('chosen');
    expect(verdictOf(plan, createdHidden)?.robots?.verdict).toBe('chosen');
    expect(verdictOf(plan, copyId)?.robots).toMatchObject({ verdict: 'latched', restoreTo: 'INDEX_FOLLOW' });

    const ids = [latched, hidden, nofollow, createdHidden, copyId];
    const results = await applyIntentRepair(plan, { only: ids });
    // The no-follow page was thin when the old editor saved it, so its sitemap
    // opt-out was latched too; only that half is repaired.
    expect(results.map((r) => r.id).sort()).toEqual([latched, nofollow, copyId].sort());
    expect(verdictOf(plan, nofollow)?.sitemap).toMatchObject({ verdict: 'latched', restoreTo: true });

    expect((await api.get(latched)).body.data.page).toMatchObject({
      robots: 'INDEX_FOLLOW', includeInSitemap: true, robotsIntent: 'INDEX_FOLLOW', sitemapIntent: true,
    });
    // The copy's intent is fixed; it stays out of the index only while its body duplicates the source.
    expect((await api.get(copyId)).body.data.page).toMatchObject({ robotsIntent: 'INDEX_FOLLOW', sitemapIntent: true });
    expect((await api.get(hidden)).body.data.page.robots).toBe('NOINDEX_FOLLOW');
    expect((await api.get(nofollow)).body.data.page).toMatchObject({ robotsIntent: 'NOINDEX_NOFOLLOW', robots: 'NOINDEX_NOFOLLOW', sitemapIntent: true });
    expect((await api.get(createdHidden)).body.data.page.robotsIntent).toBe('NOINDEX_FOLLOW');

    // Undoable, and a second run has nothing left to do for these pages.
    expect(await prisma.pageRevision.count({ where: { pageId: latched, label: 'Before index-intent repair' } })).toBe(1);
    const again = await planIntentRepair();
    expect(verdictOf(again, latched)).toBeUndefined();
    expect(await applyIntentRepair(again, { only: ids })).toEqual([]);
  });

  it('judges pages whose history predates the intent columns', async () => {
    const make = async (seed: string) => {
      const id = (await api.create({ type: 'CUSTOM', title: unique(seed), ...finished(seed) })).body.data.page.id;
      // Today's row: the migration carried a NOINDEX across into the intent.
      await prisma.customPage.update({ where: { id }, data: {
        robots: 'NOINDEX_FOLLOW', robotsIntent: 'NOINDEX_FOLLOW', includeInSitemap: true, sitemapIntent: true,
      } });
      return id;
    };
    // Forced by the scorer at a pre-migration save, never lifted.
    const forced = await make('forced');
    await givePreMigrationHistory(forced, [
      { robots: 'INDEX_FOLLOW', includeInSitemap: true, seoScore: 40, blocked: true },
      { robots: 'NOINDEX_FOLLOW', includeInSitemap: false, seoScore: 40, blocked: true },
      { robots: 'NOINDEX_FOLLOW', includeInSitemap: true, seoScore: 85, blocked: false },
    ]);
    // Set by an admin at a pre-migration save while the page was passing.
    const chosen = await make('prechosen');
    await givePreMigrationHistory(chosen, [
      { robots: 'INDEX_FOLLOW', includeInSitemap: true, seoScore: 85, blocked: false },
      { robots: 'NOINDEX_FOLLOW', includeInSitemap: true, seoScore: 85, blocked: false },
    ]);
    // Never edited before the migration: nothing to go on.
    const unknown = await make('unknown');
    await givePreMigrationHistory(unknown, []);

    const plan = await planIntentRepair();
    expect(verdictOf(plan, forced)?.robots).toMatchObject({ verdict: 'latched', restoreTo: 'INDEX_FOLLOW' });
    expect(verdictOf(plan, chosen)?.robots?.verdict).toBe('chosen');
    expect(verdictOf(plan, unknown)?.robots?.verdict).toBe('review');

    const results = await applyIntentRepair(plan, { only: [forced, chosen, unknown] });
    expect(results.map((r) => r.id)).toEqual([forced]);
    expect((await api.get(forced)).body.data.page).toMatchObject({ robots: 'INDEX_FOLLOW', robotsIntent: 'INDEX_FOLLOW' });
    expect((await api.get(unknown)).body.data.page.robotsIntent).toBe('NOINDEX_FOLLOW');
  });

  it('skips a page edited after the plan was made', async () => {
    const id = (await api.create({ type: 'CUSTOM', title: unique('Raced') })).body.data.page.id;
    await saveThroughOldEditor(id);
    await saveThroughOldEditor(id, finished('raced'));
    const plan = await planIntentRepair();
    expect(verdictOf(plan, id)?.robots?.verdict).toBe('latched');

    await api.patch(id, { shortDescription: 'Edited meanwhile' }).expect(200);
    const [result] = await applyIntentRepair(plan, { only: [id] });
    expect(result.outcome).toBe('skipped');
    expect((await api.get(id)).body.data.page.robotsIntent).toBe('NOINDEX_FOLLOW');
  });
});
