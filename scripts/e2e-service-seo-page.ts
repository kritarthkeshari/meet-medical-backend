/**
 * End-to-end check of the SEO step in service creation, through the API.
 *
 * The step creates and maintains the service's own page on the website, so this
 * walks the same calls the wizard makes:
 *
 *  - the address is checked for clashes before it is used, and a taken one is
 *    reported rather than silently changed;
 *  - the page is graded before it is saved, by the server, against the content
 *    entered in the earlier steps;
 *  - saving creates a SERVICE page tied to the service, carrying its title,
 *    description, keywords and content;
 *  - a published, indexable page is served at its address and listed in the
 *    sitemap; a draft is neither;
 *  - reopening the service finds that same page again, so a second save edits
 *    it instead of creating another;
 *  - turning search off unpublishes the page and drops it from the sitemap
 *    without destroying it — the address survives;
 *  - deleting the service does not take the page's row with it.
 *
 * Everything it creates is deleted again, even when a check fails.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();

async function call(path: string, token: string | null, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body };
}

async function login(identifier: string, password: string) {
  const r = await call('/auth/login', null, {
    method: 'POST',
    body: JSON.stringify(identifier.includes('@') ? { email: identifier, password } : { phone: identifier, password }),
  });
  const token = r.body?.data?.token ?? r.body?.token;
  if (!token) throw new Error(`Login failed for ${identifier}: ${JSON.stringify(r.body).slice(0, 200)}`);
  return token as string;
}

const problems: string[] = [];
function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!ok) problems.push(label);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function retryDb<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= 6) throw err;
      await sleep(1500);
    }
  }
}
const rand = () => Math.floor(Math.random() * 1e8).toString().padStart(8, '0');
const msg = (r: { body: any }) => String(r.body?.message ?? r.body?.error ?? '').slice(0, 140);

/**
 * The body of the service's page, as the wizard builds it from the earlier
 * steps. Long enough to be indexable: this site expects 600 words and refuses
 * to index a page under 300, which is the rule part C checks.
 */
const BODY = [
  'Docnity brings qualified physiotherapists to your home across the city. Every therapist on our panel is ' +
    'verified against their registration, carries their own equipment, and follows a plan written for your ' +
    'condition rather than a generic routine handed to everybody.',
  'A first visit begins with an assessment. The therapist reviews your history, any scans or discharge notes ' +
    'you have, and measures the movement you have now: range of motion at the affected joint, pain on ' +
    'movement, strength against resistance, and how you walk or stand. That assessment becomes the plan, and ' +
    'the plan is written down so you can see what the next six weeks look like rather than guessing.',
  'Sessions run forty-five minutes. Most of that is hands-on treatment and supervised exercise, with the last ' +
    'few minutes spent on what to practise between visits. Home exercises matter more than anything done in ' +
    'the session itself, so they are demonstrated, corrected, and left with you in writing rather than ' +
    'described once and forgotten.',
  'We cover orthopaedic rehabilitation after fractures, ligament injuries and joint replacement; neurological ' +
    "rehabilitation after a stroke or with Parkinson's disease; post-operative care following spinal and knee " +
    'surgery; sports injuries; and mobility work for elderly patients who are unsteady on their feet or have ' +
    'had a fall. Chest physiotherapy for patients recovering from a respiratory illness is available where a ' +
    'doctor has recommended it.',
  'Recovering at home changes what treatment can do. The therapist sees the stairs you actually climb, the ' +
    'bed you get out of, the bathroom you have to reach at night, and the chair you sit in all day. Advice ' +
    'given in a clinic is general; advice given in your own home is about your home. Small changes — a rail ' +
    'in the right place, a different chair height, moving what you use most within reach — often matter as ' +
    'much as the exercises.',
  'Travelling with an injury is its own setback. A patient with a fresh fracture or a replaced knee spends ' +
    'energy getting to a clinic that would have been better spent on the session, and pain afterwards makes ' +
    'the next appointment less likely to be kept. Treatment at home removes that, which is why attendance ' +
    'through a full course is markedly better than clinic attendance.',
  'The same therapist attends wherever possible, so nothing has to be explained twice and progress is judged ' +
    'by somebody who saw where you started. After each visit your notes are updated: what was done, what ' +
    'changed, what comes next. You can read them, and so can the doctor who referred you.',
  'Pricing is fixed before the first visit and shown in full, including the assessment. Packages of sessions ' +
    'are available at a lower price per session and are valid for a set number of days, so a course bought ' +
    'for a recovery is used during that recovery. Nothing is added at the door.',
  'To book, choose a time that suits you and give the address the visit should be made to. We confirm the ' +
    'therapist assigned, and you can reschedule up to a few hours beforehand. If you are unsure whether ' +
    'physiotherapy is right for your condition, our team will say so honestly rather than book a visit that ' +
    'will not help.',
].join(' ');

const pageContent = (name: string) => ({
  title: name,
  shortDescription:
    'Trained physiotherapists at home for pain relief, post-surgery recovery and mobility, with 45-minute ' +
    'sessions and a plan written for your condition.',
  mainDescription: BODY,
  highlights: ['Verified physiotherapists', 'Equipment brought to you', 'Same therapist each visit'],
  benefits: ['Recover at home', 'No travel with an injury', 'Plans written per condition'],
  whatsIncluded: ['Assessment', 'Treatment plan', 'Progress notes'],
  h2Titles: ['Physiotherapy at home', 'Conditions we treat', 'What a session involves'],
  faqs: [
    { question: 'How long is a session?', answer: 'Forty-five minutes, including assessment and exercises.' },
    { question: 'Do I need a prescription?', answer: "No, though a doctor's note helps the therapist plan." },
    { question: 'Can I book a course of sessions?', answer: 'Yes — packages are cheaper per session and valid for a set period.' },
  ],
});

(async () => {
  await retryDb(() => prisma.$queryRaw`SELECT 1`);
  const stamp = rand();
  const adminToken = await login('admin@docnity.com', 'admin123');

  const serviceName = `E2E Physiotherapy at Home ${stamp}`;
  const slug = `e2e-physiotherapy-at-home-${stamp}`;
  const serviceIds: string[] = [];
  const pageIds: string[] = [];

  try {
    // ── A. The service, created by the earlier steps ───────────────────────
    console.log('\n=== A. A service, then its page ===');
    const created = await call('/admin/nursing-services', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        name: serviceName,
        type: 'PHYSIOTHERAPY',
        description: pageContent(serviceName).shortDescription,
        aboutText: pageContent(serviceName).mainDescription,
        basePrice: 900,
        isActive: true,
      }),
    });
    const serviceId = created.body?.data?.service?.id;
    if (!serviceId) throw new Error(`Could not create the service: HTTP ${created.status} ${JSON.stringify(created.body).slice(0, 200)}`);
    serviceIds.push(serviceId);
    check('the service is created', created.status === 201);

    // ── B. The address is checked before it is used ────────────────────────
    const free = await call(`/website/pages/slug-check?slug=${slug}`, adminToken);
    check('an unused address comes back free', free.status === 200 && free.body?.data?.available === true, JSON.stringify(free.body?.data));

    // ── C. The page is graded before it is saved ───────────────────────────
    console.log('\n=== C. The score the admin sees before saving ===');
    const preview = await call('/website/pages/preview-score', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        type: 'SERVICE',
        slug,
        ...pageContent(serviceName),
        seoTitle: `${serviceName} | Docnity`,
        metaDescription: 'Book a verified physiotherapist at home. Same-day visits, 45-minute sessions, transparent pricing.',
        focusKeyword: 'physiotherapy at home',
        secondaryKeywords: ['home physiotherapy', 'physiotherapist at home'],
        robots: 'INDEX_FOLLOW',
      }),
    });
    const report = preview.body?.data;
    check(
      'the server grades the page and returns its checks',
      preview.status === 200 && typeof report?.score === 'number' && Array.isArray(report?.checks) && report.checks.length > 0,
      `score ${report?.score}, ${report?.checks?.length ?? 0} checks, ${report?.wordCount} words`,
    );

    check('a page with real content is allowed into the index', report?.indexable === true, `indexable=${report?.indexable}`);

    const thin = await call('/website/pages/preview-score', adminToken, {
      method: 'POST',
      body: JSON.stringify({ type: 'SERVICE', title: serviceName, slug, shortDescription: 'Physio.', robots: 'INDEX_FOLLOW' }),
    });
    const blocker = (thin.body?.data?.checks ?? []).find((c: any) => c.blocksIndexing && c.state === 'FAIL');
    check(
      'a page with almost no content scores below a full one',
      Number(thin.body?.data?.score) < Number(report?.score),
      `${thin.body?.data?.score} vs ${report?.score}`,
    );
    check(
      'and is refused the index outright, with the reason named',
      thin.body?.data?.indexable === false && !!blocker,
      `indexable=${thin.body?.data?.indexable} blocked by "${blocker?.label}"`,
    );

    // The wizard sends the same defaults the save applies — the schema type and
    // a canonical pointing at the page itself — so the number an admin is shown
    // is the number the page ends up with, rather than jumping on save.
    const parity = await call('/website/pages/preview-score', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        type: 'SERVICE',
        serviceId,
        slug,
        ...pageContent(serviceName),
        seoTitle: `${serviceName} | Docnity`,
        metaDescription: 'Book a verified physiotherapist at home. Same-day visits, 45-minute sessions, transparent pricing.',
        focusKeyword: 'physiotherapy at home',
        secondaryKeywords: ['home physiotherapy', 'physiotherapist at home'],
        featuredImageUrl: 'https://cdn.docnity.com/services/physiotherapy.jpg',
        featuredImageAlt: 'Physiotherapist treating a patient at home',
        schemaType: 'MedicalBusiness',
        canonicalUrl: `https://docnity.com/${slug}`,
        robots: 'INDEX_FOLLOW',
      }),
    });

    // ── D. Saving the page ─────────────────────────────────────────────────
    console.log('\n=== D. The page is saved against the service ===');
    const saved = await call('/website/pages', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        type: 'SERVICE',
        serviceId,
        status: 'PUBLISHED',
        slug,
        ...pageContent(serviceName),
        seoTitle: `${serviceName} | Docnity`,
        metaDescription: 'Book a verified physiotherapist at home. Same-day visits, 45-minute sessions, transparent pricing.',
        focusKeyword: 'physiotherapy at home',
        secondaryKeywords: ['home physiotherapy', 'physiotherapist at home'],
        featuredImageUrl: 'https://cdn.docnity.com/services/physiotherapy.jpg',
        featuredImageAlt: 'Physiotherapist treating a patient at home',
        schemaType: 'MedicalBusiness',
        canonicalUrl: `https://docnity.com/${slug}`,
        robots: 'INDEX_FOLLOW',
        includeInSitemap: true,
      }),
    });
    const page = saved.body?.data?.page;
    if (page?.id) pageIds.push(page.id);
    check(
      'the page is created, tied to the service, at the address asked for',
      saved.status === 201 && page?.serviceId === serviceId && page?.type === 'SERVICE' && page?.slug === slug,
      `HTTP ${saved.status} ${msg(saved)} slug=${page?.slug}`,
    );
    check('it carries the search title and description', page?.seoTitle?.includes(serviceName) && !!page?.metaDescription, `${page?.seoTitle}`);
    check(
      'the score the admin was shown is the score the saved page has',
      Number(parity.body?.data?.score) === Number(saved.body?.data?.seo?.score),
      `previewed ${parity.body?.data?.score}, saved ${saved.body?.data?.seo?.score}`,
    );
    const stillWarned = (saved.body?.data?.seo?.checks ?? []).filter((c: any) => c.state !== 'GOOD').map((c: any) => c.id);
    check(
      'every check the SEO step can act on passes once its fields are filled in',
      !stillWarned.some((id: string) =>
        ['seoTitle', 'metaDescription', 'focusKeyword', 'keywordInTitle', 'keywordInSlug', 'headings', 'canonical', 'schema', 'images'].includes(id),
      ),
      `still short: ${stillWarned.join(', ') || 'nothing'}`,
    );

    const taken = await call(`/website/pages/slug-check?slug=${slug}`, adminToken);
    check(
      'the one check the step cannot fix is the internal links it tells the admin to add elsewhere',
      stillWarned.length === 0 || stillWarned.every((id: string) => id === 'internalLinks'),
      `outstanding: ${stillWarned.join(', ') || 'nothing'}`,
    );

    check('that address now reads as taken', taken.body?.data?.available === false, JSON.stringify(taken.body?.data));

    // ── E. What the public site and crawlers see ───────────────────────────
    console.log('\n=== E. Live on the website ===');
    const live = await call(`/website/public/pages/${slug}`, null);
    const livePage = live.body?.data?.page ?? live.body?.data;
    check('the page is served at its address', live.status === 200 && !!livePage, `HTTP ${live.status}`);

    const sitemap = await call('/website/public/sitemap', null);
    const entries = sitemap.body?.data?.entries ?? [];
    const listed = entries.find((e: any) => String(e.loc ?? e.slug ?? '').includes(slug));
    check('and listed in the sitemap for crawlers', !!listed, `${entries.length} entries`);

    // ── F. Reopening the service finds the same page ───────────────────────
    console.log('\n=== F. Editing, not duplicating ===');
    const found = await call(`/website/pages?serviceId=${serviceId}&pageSize=10`, adminToken);
    const rows = found.body?.data?.items ?? [];
    const mine = rows.find((r: any) => r.type === 'SERVICE');
    check(
      'the wizard finds the service’s own page when it reopens',
      found.status === 200 && rows.length === 1 && mine?.id === page?.id,
      `${rows.length} page(s) for this service`,
    );

    const edited = await call(`/website/pages/${page.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ seoTitle: `${serviceName} — Book Online | Docnity`, focusKeyword: 'home physiotherapy' }),
    });
    check('a second save edits that page', edited.status === 200 && edited.body?.data?.page?.focusKeyword === 'home physiotherapy', `HTTP ${edited.status}`);
    const afterEdit = await call(`/website/pages?serviceId=${serviceId}&pageSize=10`, adminToken);
    check('and does not leave a second page behind', (afterEdit.body?.data?.items ?? []).length === 1, `${(afterEdit.body?.data?.items ?? []).length}`);

    // ── G. Turning search off ──────────────────────────────────────────────
    console.log('\n=== G. Turning search off keeps the address ===');
    const off = await call(`/website/pages/${page.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'DRAFT', robots: 'NOINDEX_FOLLOW', includeInSitemap: false }),
    });
    check('the page is unpublished rather than deleted', off.status === 200 && off.body?.data?.page?.status === 'DRAFT', `HTTP ${off.status} ${off.body?.data?.page?.status}`);

    const goneFromSitemap = await call('/website/public/sitemap', null);
    const stillListed = (goneFromSitemap.body?.data?.entries ?? []).find((e: any) => String(e.loc ?? e.slug ?? '').includes(slug));
    check('it drops out of the sitemap', !stillListed);

    const hidden = await call(`/website/public/pages/${slug}`, null);
    check('and is no longer served to the public', hidden.status === 404, `HTTP ${hidden.status}`);

    const row = await prisma.customPage.findUnique({ where: { id: page.id }, select: { slug: true } });
    check('while the row and its address survive for later', row?.slug === slug, `${row?.slug}`);

    // ── H. Deleting the service ────────────────────────────────────────────
    console.log('\n=== H. Deleting the service ===');
    const removed = await call(`/admin/nursing-services/${serviceId}`, adminToken, { method: 'DELETE' });
    const orphan = await prisma.customPage.findUnique({ where: { id: page.id }, select: { serviceId: true } });
    check(
      'deleting the service leaves its page standing, unlinked',
      removed.status === 200 && orphan !== null && orphan.serviceId === null,
      `HTTP ${removed.status} serviceId=${orphan?.serviceId}`,
    );
    if (removed.status === 200) serviceIds.length = 0;
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      await retryDb(() => prisma.customPageLocation.deleteMany({ where: { pageId: { in: pageIds } } })).catch(() => undefined);
      await retryDb(() => prisma.customPageLink.deleteMany({ where: { OR: [{ fromPageId: { in: pageIds } }, { toPageId: { in: pageIds } }] } })).catch(() => undefined);
      await retryDb(() => prisma.customPage.deleteMany({ where: { id: { in: pageIds } } }));
      await retryDb(() => prisma.nursingService.deleteMany({ where: { id: { in: serviceIds } } }));
      console.log(`  removed ${pageIds.length} page(s) and ${serviceIds.length} service(s)`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
