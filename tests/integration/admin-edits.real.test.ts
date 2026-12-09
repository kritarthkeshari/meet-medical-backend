import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// Run through scripts/test-admin-edits.mjs, which supplies a throwaway database.
// Every admin "edit, save, reload" round trip goes through the real routes,
// validation, auth, Prisma and Postgres: what the editor reads back after a
// refresh must be exactly what it saved.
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
import adminRoutes from '../../src/modules/admin/admin.routes';
import nursingRoutes from '../../src/modules/nursing/nursing.routes';
import locationsRoutes from '../../src/modules/locations/locations.routes';
import websiteRoutes from '../../src/modules/website/website.routes';
import blogRoutes from '../../src/modules/blog/blog.routes';
import { decide } from '../../src/modules/access-control/modules';

if (process.env.ADMIN_EDITS_REAL_DB !== '1' || !/127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run: this suite writes, and needs the isolated database from scripts/test-admin-edits.mjs.');
}

const app = express();
// The same parser limit as src/app.ts.
app.use(express.json({ limit: '2mb' }));
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/nursing', nursingRoutes);
app.use('/api/v1/locations', locationsRoutes);
app.use('/api/v1/website', websiteRoutes);
app.use('/api/v1/blog', blogRoutes);
app.use(errorHandler);

let auth = '';
let areaA = '';
let areaB = '';
let seq = 0;
const unique = (prefix: string) => `${prefix} ${Date.now()} ${++seq}`;

const http = {
  get: (url: string) => request(app).get(`/api/v1${url}`).set('Authorization', auth),
  post: (url: string, body: object) => request(app).post(`/api/v1${url}`).set('Authorization', auth).send(body),
  patch: (url: string, body: object) => request(app).patch(`/api/v1${url}`).set('Authorization', auth).send(body),
};

beforeAll(async () => {
  const user = await prisma.user.create({
    data: { name: 'Edits Admin', phone: `+9197${String(Date.now()).slice(-8)}`, role: 'ADMIN', status: 'ACTIVE' },
  });
  auth = `Bearer ${jwt.sign(
    { userId: user.id, phone: user.phone, role: 'ADMIN', adminSession: adminSessionBinding(user) },
    config.JWT_SECRET,
  )}`;
  areaA = (await prisma.location.create({ data: { name: unique('Area A'), city: 'Pune', centerLat: 18.5, centerLng: 73.8 } })).id;
  areaB = (await prisma.location.create({ data: { name: unique('Area B'), city: 'Pune', centerLat: 18.6, centerLng: 73.9 } })).id;
});

afterAll(async () => {
  await prisma.$disconnect();
});

// ─── Home-care services ──────────────────────────────────────────────────────

/** A full service as the admin wizard's payloadFromDraft sends it. */
function servicePayload(name: string, v: number) {
  return {
    name,
    type: 'QUICK',
    description: `Short overview v${v}`,
    aboutText: `Comprehensive description v${v}. Our nurses use sterile techniques.`,
    iconUrl: `https://cdn.example.com/icon-${v}.png`,
    images: [`https://cdn.example.com/icon-${v}.png`, `https://cdn.example.com/extra-${v}.png`],
    isActive: true,
    displayOrder: v,
    eta: `${30 + v} mins`,
    ratingConfig: { dummyEnabled: v % 2 === 0, dummyAverage: 4.5, dummyCount: 100 + v, overrideEnabled: false, overrideAverage: 4.8 },
    basePrice: 500 + v,
    perDayPrice: 1500 + v,
    strikeBasePrice: 900 + v,
    strikePerDayPrice: 2000 + v,
    bulletPoints: [{ title: `Bullet v${v}`, icon: 'check' }],
    benefits: [{ title: `Benefit v${v}`, subtitle: 'why' }],
    whoIsItFor: [`Patients v${v}`],
    badges: [`Badge v${v}`],
    whatsIncluded: [{ title: `Included v${v}` }],
    notIncluded: [{ title: `Excluded v${v}` }],
    serviceDetails: { Duration: `${v} hr` },
    faqs: [{ q: `Question v${v}?`, a: `Answer v${v}.` }],
    trustAndGuidelines: [{ title: `Trust v${v}`, subtitle: 'sub' }],
    workingDays: [1, 2, 3],
    timeSlots: [{ start: '09:00', end: `1${v % 8}:00` }],
    slotMinutes: 30 + v,
    minNoticeMinutes: 60 + v,
    recurringConfig: { enabled: false, perVisitPrice: null },
    freeCancelHours: 6 + v,
    rescheduleAllowed: v % 2 === 1,
    refundPolicy: `Refund policy v${v}`,
    carePlans: [{
      name: `Package v${v}`, description: `Pkg desc v${v}`, durationDays: 5 + v, sessionCount: null,
      sessionMinutes: null, validityDays: null, price: 3000 + v, strikePrice: 4000 + v, isActive: true,
      locationPrices: [{ locationId: areaA, price: 2800 + v, strikePrice: null }],
    }],
    durationDiscounts: [{ minDays: 7, amount: 100 + v, label: `Week v${v}` }],
    serviceLocations: [{
      locationId: v % 2 === 0 ? areaB : areaA, radiusKm: 10 + v, basePrice: 450 + v, perDayPrice: null,
      strikeBasePrice: null, strikePerDayPrice: null,
    }],
    recommendedServices: [{ name: `Rec v${v}` }],
    medicalKit: v % 2 === 0
      ? { enabled: true, kitName: `Kit v${v}`, price: 200 + v, isIncludedInPackage: false,
          items: [{ id: 'gauze', name: `Gauze v${v}`, price: 50, allowIndividual: true }] }
      : { enabled: false },
  };
}

/** What the wizard reads when it is reopened after a refresh. */
async function reopenService(id: string) {
  const [service, links] = await Promise.all([
    http.get(`/admin/nursing-services/${id}`),
    http.get(`/locations/admin/services/${id}`),
  ]);
  expect(service.status).toBe(200);
  expect(links.status).toBe(200);
  return { service: service.body.data.service, links: links.body.data };
}

function expectServiceMatches(s: any, links: any, v: number) {
  const p = servicePayload(s.name, v);
  expect(s.description).toBe(p.description);
  expect(s.aboutText).toBe(p.aboutText);
  expect(s.images).toEqual(p.images);
  expect(s.displayOrder).toBe(p.displayOrder);
  expect(s.eta).toBe(p.eta);
  expect(s.ratingConfig).toMatchObject(p.ratingConfig);
  expect(Number(s.strikeBasePrice ?? NaN)).not.toBeNaN();
  expect(s.bulletPoints).toEqual(p.bulletPoints);
  expect(s.benefits).toEqual(p.benefits);
  expect(s.whoIsItFor).toEqual(p.whoIsItFor);
  expect(s.badges).toEqual(p.badges);
  expect(s.whatsIncluded).toEqual(p.whatsIncluded);
  expect(s.notIncluded).toEqual(p.notIncluded);
  expect(s.serviceDetails).toEqual(p.serviceDetails);
  expect(s.faqs).toEqual(p.faqs);
  expect(s.trustAndGuidelines).toEqual(p.trustAndGuidelines);
  expect(s.recommendedServices).toEqual(p.recommendedServices);
  expect(s.workingDays).toEqual(p.workingDays);
  expect(s.timeSlots).toEqual(p.timeSlots);
  expect(s.slotMinutes).toBe(p.slotMinutes);
  expect(s.minNoticeMinutes).toBe(p.minNoticeMinutes);
  expect(s.freeCancelHours).toBe(p.freeCancelHours);
  expect(s.rescheduleAllowed).toBe(p.rescheduleAllowed);
  expect(s.refundPolicy).toBe(p.refundPolicy);
  expect(s.carePlans.map((cp: any) => [cp.name, cp.description, Number(cp.price)]))
    .toEqual([[`Package v${v}`, `Pkg desc v${v}`, 3000 + v]]);
  expect(s.durationDiscounts.map((d: any) => [d.minDays, Number(d.amount), d.label])).toEqual([[7, 100 + v, `Week v${v}`]]);
  const linkIds = (links.links ?? []).map((l: any) => l.locationId);
  expect(linkIds).toEqual([v % 2 === 0 ? areaB : areaA]);
  // The area's own price and radius for this service.
  const link = links.links[0];
  expect(Number(link.basePrice)).toBe(450 + v);
  expect(Number(link.radiusKm)).toBe(10 + v);
  // The package's price in an area: it has to survive the package being recreated.
  expect((links.planPrices ?? []).map((pp: any) => [pp.locationId, Number(pp.price)])).toEqual([[areaA, 2800 + v]]);
  expect(s.medicalKit).toEqual(p.medicalKit);
}

describe('home-care service edits survive a reload', () => {
  it('saves every field on create, then on each later edit', async () => {
    const name = unique('Wound Dressing at Home');
    const created = await http.post('/admin/nursing-services', servicePayload(name, 1));
    expect(created.status).toBe(201);
    const id = created.body.data.service.id;

    let { service, links } = await reopenService(id);
    expectServiceMatches(service, links, 1);

    for (const v of [2, 3, 4]) {
      const saved = await http.patch(`/admin/nursing-services/${id}`, servicePayload(name, v));
      expect(saved.status).toBe(200);
      ({ service, links } = await reopenService(id));
      expectServiceMatches(service, links, v);
    }
  });

  it('can clear optional text and lists', async () => {
    const name = unique('Clearable');
    const id = (await http.post('/admin/nursing-services', servicePayload(name, 1))).body.data.service.id;
    const cleared = await http.patch(`/admin/nursing-services/${id}`, {
      ...servicePayload(name, 1),
      // What the wizard sends for fields the admin emptied.
      description: '', aboutText: '', eta: null, faqs: [], badges: [], bulletPoints: [],
      refundPolicy: '', carePlans: [], durationDiscounts: [],
    });
    expect(cleared.status).toBe(200);
    const { service } = await reopenService(id);
    expect(service.description ?? '').toBe('');
    expect(service.aboutText ?? '').toBe('');
    expect(service.eta).toBeNull();
    expect(service.faqs).toEqual([]);
    expect(service.badges).toEqual([]);
    expect(service.bulletPoints).toEqual([]);
    expect(service.refundPolicy).toBeNull();
    expect(service.carePlans).toEqual([]);
    expect(service.durationDiscounts).toEqual([]);
  });

  it('can still be opened and edited while switched off', async () => {
    const name = unique('Paused service');
    const id = (await http.post('/admin/nursing-services', { ...servicePayload(name, 1), isActive: false })).body.data.service.id;
    const saved = await http.patch(`/admin/nursing-services/${id}`, { ...servicePayload(name, 2), isActive: false });
    expect(saved.status).toBe(200);
    const reopened = await http.get(`/admin/nursing-services/${id}`);
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.service.aboutText).toBe(servicePayload(name, 2).aboutText);
    expect(reopened.body.data.service.isActive).toBe(false);
  });

  it('keeps switched-off packages through a reload', async () => {
    const name = unique('Inactive package');
    const body = servicePayload(name, 1);
    body.carePlans.push({ ...body.carePlans[0], name: 'Paused package', isActive: false });
    const id = (await http.post('/admin/nursing-services', body)).body.data.service.id;
    // Reopen and save untouched, as the editor does: the paused package must survive.
    const { service } = await reopenService(id);
    expect((await http.patch(`/admin/nursing-services/${id}`, { ...body, carePlans: service.carePlans })).status).toBe(200);
    const reopened = await http.get(`/admin/nursing-services/${id}`);
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.service.carePlans.map((cp: any) => cp.name).sort()).toEqual(['Package v1', 'Paused package']);
  });
});

describe('the patient app sees an admin edit at once', () => {
  it('serves the edited text from the public detail', async () => {
    const name = unique('Public view');
    const id = (await http.post('/admin/nursing-services', servicePayload(name, 1))).body.data.service.id;
    await http.patch(`/admin/nursing-services/${id}`, servicePayload(name, 2));
    const pub = await request(app).get(`/api/v1/nursing/services/${id}`);
    expect(pub.status).toBe(200);
    expect(pub.body.data.service.aboutText).toBe(servicePayload(name, 2).aboutText);
  });

  it('lists a switched-off service for the admin only', async () => {
    const name = unique('Hidden from app');
    const id = (await http.post('/admin/nursing-services', { ...servicePayload(name, 1), isActive: false })).body.data.service.id;
    const adminList = (await http.get('/admin/nursing-services')).body.data.services.map((s: any) => s.id);
    const publicList = (await request(app).get('/api/v1/nursing/services')).body.data.services.map((s: any) => s.id);
    expect(adminList).toContain(id);
    expect(publicList).not.toContain(id);
  });
});

// ─── Custom pages ────────────────────────────────────────────────────────────

describe('custom page edits survive a reload', () => {
  it('saves every content field on each edit', async () => {
    const created = await http.post('/website/pages', { type: 'CUSTOM', title: unique('About Docnity') });
    expect(created.status).toBe(201);
    const id = created.body.data.page.id;

    for (const v of [1, 2, 3]) {
      const body = {
        title: `About Docnity v${v}`,
        shortDescription: `Short v${v}`,
        mainDescription: `<p>Main body v${v}</p>`,
        highlights: [`Highlight v${v}`],
        benefits: [`Benefit v${v}`],
        whatsIncluded: [`Included v${v}`],
        faqs: [{ question: `Q v${v}?`, answer: `A v${v}.` }],
        seoTitle: `SEO title v${v}`,
        metaDescription: `Meta v${v}`,
        focusKeyword: `keyword v${v}`,
        secondaryKeywords: [`second v${v}`],
        h2Titles: [`H2 v${v}`],
        ctaText: `Book v${v}`,
        priceAmount: 100 + v,
        customCss: `.x{color:#00${v}}`,
      };
      const saved = await http.patch(`/website/pages/${id}`, body);
      expect(saved.status).toBe(200);
      const { page } = (await http.get(`/website/pages/${id}`)).body.data;
      expect(page).toMatchObject({ ...body, priceAmount: expect.anything() });
      expect(Number(page.priceAmount)).toBe(100 + v);
    }
  });

  it('saves a published page in place', async () => {
    const id = (await http.post('/website/pages', { type: 'CUSTOM', title: unique('Live page'), mainDescription: 'x'.repeat(400) })).body.data.page.id;
    expect((await http.post(`/website/pages/${id}/publish`, {})).status).toBe(200);
    const saved = await http.patch(`/website/pages/${id}`, { status: 'PUBLISHED', mainDescription: '<p>Edited while live</p>' });
    expect(saved.status).toBe(200);
    const { page } = (await http.get(`/website/pages/${id}`)).body.data;
    expect(page.status).toBe('PUBLISHED');
    expect(page.mainDescription).toBe('<p>Edited while live</p>');
  });
});

// ─── Blog posts ──────────────────────────────────────────────────────────────

describe('blog post edits survive a reload', () => {
  it('saves every field on each edit, draft and published', async () => {
    const created = await http.post('/blog/posts', { title: unique('Caring for wounds'), content: '<p>first</p>' });
    expect(created.status).toBe(201);
    const id = created.body.data.post.id;

    for (const [v, status] of [[1, 'DRAFT'], [2, 'PUBLISHED'], [3, 'PUBLISHED']] as const) {
      const body = {
        title: `Caring for wounds v${v}`,
        status,
        excerpt: `Excerpt v${v}`,
        content: `<h2>Heading v${v}</h2><p>${'Body text. '.repeat(50)} v${v}</p>`,
        coverImageUrl: `https://cdn.example.com/cover-${v}.png`,
        coverImageAlt: `Cover v${v}`,
        category: `Category v${v}`,
        tags: [`tag${v}`],
        authorName: `Author v${v}`,
        seoTitle: `SEO v${v}`,
        metaDescription: `Meta v${v}`,
        focusKeyword: `focus v${v}`,
      };
      const saved = await http.patch(`/blog/posts/${id}`, body);
      expect(saved.status).toBe(200);
      const { post } = (await http.get(`/blog/posts/${id}`)).body.data;
      expect(post).toMatchObject(body);
    }
  });

  it('saves a long article', async () => {
    const id = (await http.post('/blog/posts', { title: unique('Long read'), content: '<p>x</p>' })).body.data.post.id;
    // ~150 KB of HTML: well inside the 200,000-character limit the schema allows.
    const content = `<p>${'A long paragraph about home nursing care. '.repeat(3500)}</p>`.slice(0, 150_000);
    const saved = await http.patch(`/blog/posts/${id}`, { content });
    expect(saved.status).toBe(200);
    expect((await http.get(`/blog/posts/${id}`)).body.data.post.content).toBe(content);
  });
});

describe('an oversized save says so', () => {
  it('answers 413 with a readable message, not a bare 500', async () => {
    const id = (await http.post('/blog/posts', { title: unique('Huge'), content: '<p>x</p>' })).body.data.post.id;
    const saved = await http.patch(`/blog/posts/${id}`, { content: 'x'.repeat(2.5 * 1024 * 1024) });
    expect(saved.status).toBe(413);
    expect(saved.body.errors?.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('team roles', () => {
  const id = '60e76451-7244-46a0-8213-3529f28509eb';
  const can = (method: string, path: string, permissions: object) =>
    decide({ method, path: `/api/v1${path}`, body: {} }, permissions as never).allowed;

  it('lets Services view open, and Services edit save, a service with its areas', () => {
    for (const path of ['/admin/nursing-services', `/admin/nursing-services/${id}`, `/locations/admin/services/${id}`, '/admin/locations']) {
      expect(can('GET', path, { services: 'READ' })).toBe(true);
    }
    expect(can('PATCH', `/admin/nursing-services/${id}`, { services: 'READ' })).toBe(false);
    expect(can('PATCH', `/admin/nursing-services/${id}`, { services: 'WRITE' })).toBe(true);
    // Changing areas themselves is still the Locations module's.
    expect(can('PUT', `/locations/admin/services/${id}`, { services: 'WRITE' })).toBe(false);
    expect(can('GET', `/admin/nursing-services/${id}`, {})).toBe(false);
  });

  it('keeps areas and package area prices when an editor could not read them', async () => {
    const name = unique('Areas unreadable');
    const id = (await http.post('/admin/nursing-services', servicePayload(name, 1))).body.data.service.id;
    const body: any = servicePayload(name, 3);
    delete body.serviceLocations;
    body.carePlans = body.carePlans.map(({ locationPrices: _drop, ...cp }: any) => ({ ...cp, name: 'Package v1' }));
    expect((await http.patch(`/admin/nursing-services/${id}`, body)).status).toBe(200);
    const { links } = await reopenService(id);
    expect(links.links.map((l: any) => l.locationId)).toEqual([areaA]);
    expect(links.planPrices.map((pp: any) => [pp.carePlanName, pp.locationId, pp.price])).toEqual([['Package v1', areaA, 2801]]);
  });
});
