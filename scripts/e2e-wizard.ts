/**
 * End-to-end check of the four-step wizard, using the exact request shapes the
 * browser sends.
 *
 * The wizard was written against the schema rather than against the API, so
 * this drives the real endpoints in the real order: pickers -> create on
 * leaving step 1 -> preview-score while typing -> update -> publish -> read the
 * page back the way the website does. Every block type in the palette is sent,
 * because a type the schema rejects would fail only at the moment an operator
 * tries to save an hour of work.
 *
 * Cleans up after itself.
 */
import { AuthService } from '../src/modules/auth/auth.service';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';

/// Every type StepContent offers. Kept in sync by hand; the assert below is
/// what catches it going stale.
const PALETTE = [
  'HERO', 'SERVICE_INTRO', 'TEXT', 'LIST',
  'KEY_HIGHLIGHTS', 'BENEFITS', 'OUR_SERVICES', 'WHY_CHOOSE_US', 'HOW_IT_WORKS', 'ICON_BOX',
  'PRICING_TABLE', 'FAQS', 'TESTIMONIALS', 'CTA', 'MAP_LOCATION',
  'IMAGE', 'GALLERY', 'VIDEO', 'DIVIDER', 'SPACER', 'CUSTOM_HTML',
];

async function call(path: string, token: string, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body: body as any };
}

const problems: string[] = [];
function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!ok) problems.push(`${label}${detail ? `: ${detail}` : ''}`);
}

function body(area: string): string {
  const lines = [
    `A home visit in ${area} starts with a short assessment before anything is administered.`,
    `Our team covering ${area} carries sterile, single-use equipment on every call without exception.`,
    `Families across ${area} most often ask how quickly somebody can actually reach their address.`,
    `Consumables used on a visit in ${area} are disposed of under biomedical waste rules, not in household bins.`,
    `Charges for ${area} are quoted before the visit is confirmed, and nothing is added afterwards.`,
    `Every professional working in ${area} is police-verified and carries a photo identity card.`,
  ];
  return Array.from({ length: 9 }, (_, i) => lines[i % lines.length]).join('\n\n');
}

(async () => {
  const login: any = await AuthService.login('admin@docnity.com', 'admin123');
  const token: string = login.token ?? login.accessToken;
  if (!token) throw new Error('Could not obtain an admin token.');

  // ── The wizard's own first two requests ────────────────────────────────
  console.log('\n=== Wizard boot ===');
  const pickers = await call('/website/pickers', token);
  check('GET /website/pickers', pickers.status === 200, `HTTP ${pickers.status}`);
  const services = pickers.body?.data?.services ?? [];
  const locations = pickers.body?.data?.locations ?? [];
  check('pickers returned at least one service', services.length > 0, `${services.length} service(s)`);
  check('pickers returned at least one location', locations.length > 0, `${locations.length} location(s)`);

  const settings = await call('/website/seo-settings', token);
  check('GET /website/seo-settings', settings.status === 200, `HTTP ${settings.status}`);

  if (services.length === 0 || locations.length === 0) {
    console.log('\nCannot continue without a service and a location to point a page at.');
    process.exit(1);
  }

  const service = services[0];
  const location = locations[0];
  const area = `${location.name}`;
  const slug = `e2e-wizard-${Date.now().toString(36)}`;

  // ── Step 1: auto-suggest, then the save that happens on Next ───────────
  console.log('\n=== Step 1 — Details ===');
  const suggest = await call(
    `/website/pages/suggest?type=SERVICE_LOCATION&serviceId=${service.id}&locationId=${location.id}`,
    token,
  );
  check('GET /pages/suggest', suggest.status === 200, `HTTP ${suggest.status}`);
  check('suggest filled a meta description', !!suggest.body?.data?.metaDescription);

  const slugCheck = await call(`/website/pages/slug-check?slug=${slug}`, token);
  check('GET /pages/slug-check', slugCheck.status === 200 && slugCheck.body?.data?.available === true);

  const created = await call('/website/pages', token, {
    method: 'POST',
    body: JSON.stringify({
      type: 'SERVICE_LOCATION',
      status: 'DRAFT',
      title: `${service.name} in ${area}`,
      slug,
      serviceId: service.id,
      locationId: location.id,
      blocks: [],
      highlights: [],
      benefits: [],
      whatsIncluded: [],
      faqs: [],
      secondaryKeywords: [],
      h2Titles: [],
      h3Titles: [],
      galleryImages: [],
      schemaType: 'LocalBusiness',
      robots: 'INDEX_FOLLOW',
      includeInSitemap: true,
      sitemapPriority: 0.8,
      changeFrequency: 'WEEKLY',
      template: 'service-location',
      headerStyle: 'default',
      footerStyle: 'default',
      showBreadcrumb: true,
      showWhatsApp: true,
      visibility: 'PUBLIC',
      ctaText: 'Book Now',
      ctaLink: '/booking',
    }),
  });
  check('POST /pages (save on leaving step 1)', created.status === 201 || created.status === 200,
    `HTTP ${created.status} ${JSON.stringify(created.body?.message ?? created.body?.errors ?? '')}`);
  const pageId: string = created.body?.data?.page?.id;
  if (!pageId) {
    console.log('\nNo page id came back; cannot continue.');
    process.exit(1);
  }

  // ── Steps 2–3: the live score, then the full content payload ───────────
  console.log('\n=== Steps 2 & 3 — SEO and content ===');
  const thin = await call('/website/pages/preview-score', token, {
    method: 'POST',
    body: JSON.stringify({ id: pageId, title: `${service.name} in ${area}`, slug, mainDescription: 'Too short.' }),
  });
  check('POST /pages/preview-score on a thin draft', thin.status === 200, `HTTP ${thin.status}`);
  check('a thin draft is not indexable', thin.body?.data?.indexable === false,
    `indexable=${thin.body?.data?.indexable}, score=${thin.body?.data?.score}`);

  const blocks = PALETTE.map((type, i) => ({
    id: `b_${i}`,
    type,
    enabled: true,
    props:
      type === 'CUSTOM_HTML'
        ? { html: '<p>Registered under the Clinical Establishments Act.</p>' }
        : type === 'SPACER'
          ? { height: 32 }
          : type === 'DIVIDER'
            ? {}
            : { heading: `${type.replace(/_/g, ' ').toLowerCase()} for ${area}`, body: body(area).slice(0, 400) },
  }));

  const full = {
    title: `${service.name} in ${area}`,
    slug,
    shortDescription: `Book ${service.name.toLowerCase()} at home in ${area} from verified professionals.`,
    mainDescription: body(area),
    blocks,
    highlights: ['Verified professionals', 'Sterile single-use kit', 'Transparent pricing'],
    benefits: ['No travel, no waiting room', 'Care in familiar surroundings', 'Same-day slots'],
    whatsIncluded: ['Assessment', 'Procedure', 'Biomedical waste disposal'],
    faqs: [
      { question: `Who performs the visit in ${area}?`, answer: 'A registered professional, police-verified and carrying photo identification.' },
      { question: 'How quickly can somebody reach me?', answer: 'Most visits are attended within ninety minutes of confirmation.' },
      { question: 'Is the price quoted final?', answer: 'Yes. The amount shown before you confirm is the amount charged.' },
    ],
    seoTitle: `${service.name} in ${area} | Verified Home Visits`,
    metaDescription: `Book ${service.name.toLowerCase()} at home in ${area}. Verified professionals, sterile equipment and pricing confirmed before the visit.`,
    focusKeyword: `${service.name.toLowerCase()} in ${area.toLowerCase()}`,
    secondaryKeywords: [`home ${service.name.toLowerCase()}`, `${area.toLowerCase()} home care`],
    h2Titles: [`Why choose us in ${area}`, 'How it works', 'What it costs'],
    h3Titles: ['Before the visit', 'After the visit'],
    priceAmount: 499,
    priceNote: 'Starting from, inclusive of visit charges',
    featuredImageUrl: 'https://images.docnity.in/home-visit.jpg',
    featuredImageAlt: `A nurse attending a patient at home in ${area}`,
  };

  const scored = await call('/website/pages/preview-score', token, {
    method: 'POST',
    body: JSON.stringify({ ...full, id: pageId }),
  });
  check('POST /pages/preview-score on the full draft', scored.status === 200, `HTTP ${scored.status}`);
  const score = scored.body?.data?.score ?? 0;
  check('the full draft scores well', score >= 70, `score=${score}`);
  check('the full draft is indexable', scored.body?.data?.indexable === true,
    (scored.body?.data?.checks ?? [])
      .filter((c: any) => c.blocksIndexing && c.state === 'FAIL')
      .map((c: any) => c.label)
      .join(', ') || 'no blocking failures reported');

  const updated = await call(`/website/pages/${pageId}`, token, {
    method: 'PATCH',
    body: JSON.stringify(full),
  });
  check('PATCH /pages/:id with every palette block', updated.status === 200,
    `HTTP ${updated.status} ${JSON.stringify(updated.body?.errors ?? updated.body?.message ?? '')}`);
  check('all blocks were stored', (updated.body?.data?.page?.blocks ?? []).length === PALETTE.length,
    `${(updated.body?.data?.page?.blocks ?? []).length}/${PALETTE.length}`);

  // ── Step 4: publish, then read it back the way the site does ───────────
  console.log('\n=== Step 4 — Publish ===');
  const published = await call(`/website/pages/${pageId}/publish`, token, { method: 'POST' });
  check('POST /pages/:id/publish', published.status === 200, `HTTP ${published.status}`);

  const fresh = await call(`/website/pages/${pageId}`, token);
  check('the page reads back as PUBLISHED', fresh.body?.data?.page?.status === 'PUBLISHED',
    `status=${fresh.body?.data?.page?.status}`);
  check('it kept its INDEX directive', fresh.body?.data?.page?.robots?.startsWith('INDEX'),
    `robots=${fresh.body?.data?.page?.robots}`);

  const publicRes = await fetch(`${API}/website/public/pages/${slug}`);
  const publicBody: any = await publicRes.json().catch(() => ({}));
  check('the public endpoint serves it', publicRes.status === 200, `HTTP ${publicRes.status}`);
  check('the public page carries its blocks', (publicBody?.data?.page?.blocks ?? []).length === PALETTE.length,
    `${(publicBody?.data?.page?.blocks ?? []).length} block(s)`);
  check('the public page carries FAQ schema', JSON.stringify(publicBody?.data?.page?.schemaJson ?? {}).includes('FAQPage'));

  const sitemap = await fetch(`${API}/website/public/sitemap`);
  const sitemapBody: any = await sitemap.json().catch(() => ({}));
  // Entries are { loc, lastmod, changefreq, priority } — the shape sitemap.xml needs.
  const inSitemap = (sitemapBody?.data?.entries ?? []).some((e: any) => String(e.loc ?? '').endsWith(`/${slug}`));
  check('it appears in the sitemap', inSitemap);

  // ── Scheduling, which step 4 also writes ───────────────────────────────
  const when = new Date(Date.now() + 3600_000).toISOString();
  const scheduled = await call(`/website/pages/${pageId}`, token, {
    method: 'PATCH',
    body: JSON.stringify({ publishAt: when, status: 'SCHEDULED' }),
  });
  check('PATCH with publishAt + SCHEDULED', scheduled.status === 200,
    `HTTP ${scheduled.status} ${JSON.stringify(scheduled.body?.errors ?? '')}`);

  // ── An admin's own no-index has to outlive a rescore ───────────────────
  //
  // The scorer may only tighten. Nothing in it may promote a page the admin
  // deliberately hid, and a later edit must not quietly undo that decision.
  console.log('\n=== Admin intent ===');
  await call(`/website/pages/${pageId}`, token, {
    method: 'PATCH',
    body: JSON.stringify({ robots: 'NOINDEX_FOLLOW', includeInSitemap: false, status: 'DRAFT', publishAt: null }),
  });
  const rescored = await call(`/website/pages/${pageId}`, token, {
    method: 'PATCH',
    body: JSON.stringify({ shortDescription: 'An edit that touches nothing to do with indexing.' }),
  });
  check('an explicit no-index survives a later edit',
    rescored.body?.data?.page?.robots === 'NOINDEX_FOLLOW',
    `robots=${rescored.body?.data?.page?.robots}`);
  check('and stays out of the sitemap', rescored.body?.data?.page?.includeInSitemap === false);

  const backOn = await call(`/website/pages/${pageId}`, token, {
    method: 'PATCH',
    body: JSON.stringify({ robots: 'INDEX_FOLLOW', includeInSitemap: true }),
  });
  check('turning indexing back on works on a page that passes its checks',
    backOn.body?.data?.page?.robots === 'INDEX_FOLLOW',
    `robots=${backOn.body?.data?.page?.robots}`);

  // ── A page covering several areas ──────────────────────────────────────
  //
  // One page, many locations. The primary drives the URL and the postal
  // address; every area has to reach areaServed and the join table, and a page
  // sharing any one of them has to count as a duplicate-check neighbour.
  console.log('\n=== Several areas on one page ===');
  const many = pickers.body.data.locations.slice(0, Math.min(3, locations.length));
  if (many.length < 2) {
    console.log('  skipped — needs at least two locations seeded');
  } else {
    const manySlug = `e2e-multi-${Date.now().toString(36)}`;
    const created2 = await call('/website/pages', token, {
      method: 'POST',
      body: JSON.stringify({
        ...full,
        slug: manySlug,
        type: 'SERVICE_LOCATION',
        serviceId: service.id,
        locationIds: many.map((l: any) => l.id),
      }),
    });
    check('POST /pages with several locationIds', created2.status === 201,
      `HTTP ${created2.status} ${JSON.stringify(created2.body?.errors ?? created2.body?.message ?? '')}`);

    const p2 = created2.body?.data?.page;
    check('every area was stored', (p2?.locationIds ?? []).length === many.length,
      `${(p2?.locationIds ?? []).length}/${many.length}`);
    check('the first chosen area became the primary', p2?.locationId === many[0].id);

    const served = JSON.stringify(p2?.schemaJson ?? {});
    check('areaServed lists every area',
      many.every((l: any) => served.includes(l.name)),
      many.filter((l: any) => !served.includes(l.name)).map((l: any) => l.name).join(', ') || 'all present');
    check('the postal address names only the primary',
      served.includes(`"addressLocality":"${many[0].name}"`));

    // Reordering has to move the primary, and with it the address.
    const reordered = await call(`/website/pages/${p2.id}`, token, {
      method: 'PATCH',
      body: JSON.stringify({ locationIds: [many[1].id, many[0].id, ...many.slice(2).map((l: any) => l.id)] }),
    });
    check('reordering moves the primary', reordered.body?.data?.page?.locationId === many[1].id,
      `primary=${reordered.body?.data?.page?.locationId}`);

    // Dropping to one area has to leave exactly one join row behind.
    const narrowed = await call(`/website/pages/${p2.id}`, token, {
      method: 'PATCH',
      body: JSON.stringify({ locationIds: [many[0].id] }),
    });
    check('narrowing to one area removes the others',
      (narrowed.body?.data?.page?.locationIds ?? []).length === 1,
      `${(narrowed.body?.data?.page?.locationIds ?? []).length} left`);

    // A service+location page with no area at all must be refused.
    const noArea = await call('/website/pages', token, {
      method: 'POST',
      body: JSON.stringify({ ...full, slug: `${manySlug}-bad`, type: 'SERVICE_LOCATION', serviceId: service.id, locationIds: [] }),
    });
    check('a service+location page with no area is rejected', noArea.status === 400,
      `HTTP ${noArea.status}`);

    await call(`/website/pages/${p2.id}`, token, { method: 'DELETE' });
    await call(`/website/pages/${p2.id}/permanent`, token, { method: 'DELETE' });
  }

  // ── Clean up ───────────────────────────────────────────────────────────
  await call(`/website/pages/${pageId}`, token, { method: 'DELETE' });
  const purged = await call(`/website/pages/${pageId}/permanent`, token, { method: 'DELETE' });
  check('cleaned up the test page', purged.status === 200, `HTTP ${purged.status}`);

  console.log(
    problems.length
      ? `\nPROBLEMS (${problems.length}):\n  - ${problems.join('\n  - ')}`
      : '\nEvery wizard request the browser makes was accepted and behaved as designed.',
  );
  process.exit(problems.length ? 1 : 0);
})().catch((e) => {
  console.error('\nThe run itself failed:', e?.message ?? e);
  process.exit(1);
});
