/**
 * End-to-end check of the website-management flow against the running API.
 *
 * Creates a thin page, then the same page with real content, and asserts that
 * the scorer treats them differently — because the whole design rests on that
 * one behaviour. Cleans up after itself.
 */
import { AuthService } from '../src/modules/auth/auth.service';

const API = 'http://localhost:5000/api/v1';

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
  return { status: res.status, body };
}

function paragraphs(area: string, n: number): string {
  const lines = [
    `Every ${area} visit begins with a short assessment before anything else happens.`,
    `Our team covering ${area} carries sterile single-use equipment on every call.`,
    `Families in ${area} most often ask how quickly somebody can reach them.`,
    `Consumables used on a ${area} visit are disposed of under biomedical waste rules.`,
    `Payment for a ${area} appointment is settled after the visit, with a receipt on request.`,
  ];
  const out: string[] = [];
  while (out.join(' ').split(/\s+/).length < n) out.push(...lines);
  return out.join(' ');
}

(async () => {
  const problems: string[] = [];
  const created: string[] = [];

  const { token } = await AuthService.login('admin@docnity.com', 'admin123');
  console.log('  admin token obtained');

  // ── 1. A thin page must be refused indexing ───────────────────────────────
  const thin = await call('/website/pages', token, {
    method: 'POST',
    body: JSON.stringify({
      type: 'INFORMATIONAL',
      title: 'E2E Thin Page',
      slug: 'e2e-thin-page',
      seoTitle: 'E2E Thin Page — Docnity Test Fixture',
      metaDescription:
        'A deliberately thin page used by the end-to-end check to prove the SEO scorer refuses to index pages with no real content on them.',
      focusKeyword: 'e2e thin page',
      mainDescription: 'Barely any content here at all.',
      status: 'PUBLISHED',
    }),
  });
  if (thin.status !== 201) {
    problems.push(`thin page create returned ${thin.status}: ${JSON.stringify(thin.body).slice(0, 160)}`);
  } else {
    created.push(thin.body.data.page.id);
    const p = thin.body.data.page;
    const seo = thin.body.data.seo;
    console.log(`  thin page   score=${p.seoScore}  robots=${p.robots}  sitemap=${p.includeInSitemap}  words=${seo.wordCount}`);
    if (p.robots.startsWith('INDEX')) problems.push('a thin page was left indexable');
    if (p.includeInSitemap) problems.push('a thin page was put in the sitemap');
  }

  // ── 2. A substantial page must be indexable ───────────────────────────────
  const rich = await call('/website/pages', token, {
    method: 'POST',
    body: JSON.stringify({
      type: 'INFORMATIONAL',
      title: 'Injection at Home in E2E Testville',
      slug: 'e2e-rich-page',
      seoTitle: 'Injection at Home in E2E Testville | Docnity',
      metaDescription:
        'Book a safe, painless injection at home in E2E Testville from verified healthcare professionals. Hygienic, affordable and available around the clock.',
      focusKeyword: 'injection at home in e2e testville',
      h2Titles: ['Safe and painless', 'Why choose us', 'Our process', 'What it costs'],
      mainDescription: paragraphs('E2E Testville', 800),
      ctaLink: '/booking',
      featuredImageUrl: '/images/e2e.jpg',
      featuredImageAlt: 'A nurse giving an injection at a patient home',
      schemaType: 'LocalBusiness',
      faqs: [
        { question: 'Is it safe at home?', answer: 'Yes, when given by a trained nurse using sterile equipment.' },
        { question: 'Do you use a new syringe?', answer: 'Always, opened in front of you.' },
        { question: 'Are nurses verified?', answer: 'Every nurse is background and registration checked.' },
      ],
      status: 'PUBLISHED',
    }),
  });
  if (rich.status !== 201) {
    problems.push(`rich page create returned ${rich.status}: ${JSON.stringify(rich.body).slice(0, 160)}`);
  } else {
    created.push(rich.body.data.page.id);
    const p = rich.body.data.page;
    const seo = rich.body.data.seo;
    console.log(`  rich page   score=${p.seoScore}  robots=${p.robots}  sitemap=${p.includeInSitemap}  words=${seo.wordCount}`);
    if (!p.robots.startsWith('INDEX')) problems.push(`a substantial page was blocked (score ${p.seoScore})`);
    if (!p.includeInSitemap) problems.push('a substantial page was kept out of the sitemap');
    if (!p.schemaJson) problems.push('no JSON-LD was generated');
  }

  // ── 3. It must be readable on the public endpoint ─────────────────────────
  const pub = await fetch(`${API}/website/public/pages/e2e-rich-page`).then((r) => r.json());
  const page = pub?.data?.page;
  console.log(`  public read  ${page ? `OK — "${page.seoTitle}"` : 'FAILED'}`);
  if (!page) problems.push('the published page is not readable on the public endpoint');
  else if (!page.schemaJson) problems.push('public payload carries no schemaJson');

  // ── 4. Only the indexable one may reach the sitemap ───────────────────────
  const sm = await fetch(`${API}/website/public/sitemap`).then((r) => r.json());
  const locs: string[] = (sm?.data?.entries ?? []).map((e: { loc: string }) => e.loc);
  console.log(`  sitemap      ${locs.length} entr${locs.length === 1 ? 'y' : 'ies'}`);
  if (!locs.some((l) => l.endsWith('/e2e-rich-page'))) problems.push('the good page is missing from the sitemap');
  if (locs.some((l) => l.endsWith('/e2e-thin-page'))) problems.push('the thin page reached the sitemap');

  // ── 5. Renaming a live slug must leave a 301 behind ───────────────────────
  if (created[1]) {
    await call(`/website/pages/${created[1]}`, token, {
      method: 'PATCH',
      body: JSON.stringify({ slug: 'e2e-rich-page-renamed' }),
    });
    const old = await fetch(`${API}/website/public/pages/e2e-rich-page`).then((r) => r.json());
    const to = old?.data?.redirect?.to;
    console.log(`  redirect     ${to ? `301 -> ${to}` : 'MISSING'}`);
    if (to !== '/e2e-rich-page-renamed') problems.push('renaming a published slug left no redirect');
  }

  // ── 6. A page with a price must survive the wizard's round trip ───────────
  //
  // The wizard reads a page, edits one field and posts the whole object back on
  // every keystroke. `priceAmount` is a Decimal, and Prisma serialises a Decimal
  // as a string, so handing one back used to fail validation every time: the
  // live score sat at zero and the page could not be saved at all.
  const priced = await call('/website/pages', token, {
    method: 'POST',
    body: JSON.stringify({
      type: 'INFORMATIONAL',
      title: 'E2E Priced Page',
      slug: 'e2e-priced-page',
      seoTitle: 'E2E Priced Page — Docnity Test Fixture',
      metaDescription:
        'A page carrying a price, used by the end-to-end check to prove the wizard can read a page back and rescore it without the price breaking validation.',
      focusKeyword: 'e2e priced page',
      mainDescription: paragraphs('E2E Testville', 400),
      priceAmount: 1499.5,
      status: 'DRAFT',
    }),
  });
  if (priced.status !== 201) {
    problems.push(`priced page create returned ${priced.status}: ${JSON.stringify(priced.body).slice(0, 160)}`);
  } else {
    const id = priced.body.data.page.id;
    created.push(id);

    if (typeof priced.body.data.page.priceAmount !== 'number') {
      problems.push(`create returned priceAmount as ${typeof priced.body.data.page.priceAmount}, not a number`);
    }

    const read = await call(`/website/pages/${id}`, token);
    const stored = read.body?.data?.page ?? read.body?.data;
    console.log(`  priced page  priceAmount is a ${typeof stored.priceAmount} (${stored.priceAmount})`);
    if (typeof stored.priceAmount !== 'number') {
      problems.push(`reading a page back gives priceAmount as ${typeof stored.priceAmount}, which cannot be posted back`);
    }

    // Exactly what the wizard's live panel sends: the whole page, unchanged.
    const scored = await call('/website/pages/preview-score', token, {
      method: 'POST',
      body: JSON.stringify({ ...stored, id }),
    });
    console.log(`  live score   HTTP ${scored.status}  score=${scored.body?.data?.score}`);
    if (scored.status !== 200) {
      problems.push(`scoring a page read straight back returned ${scored.status}: ${JSON.stringify(scored.body).slice(0, 200)}`);
    } else if (!scored.body?.data?.score) {
      problems.push('a page with content scored zero');
    }

    // And the score has to move when content is added, or the panel is decoration.
    const better = await call('/website/pages/preview-score', token, {
      method: 'POST',
      body: JSON.stringify({
        ...stored,
        id,
        h2Titles: ['What it covers', 'How it works', 'What it costs'],
        faqs: [
          { question: 'What does it cost?', answer: 'The price shown includes the visit and the consumables.' },
          { question: 'How soon can someone come?', answer: 'Usually the same day, and always within twenty-four hours.' },
          { question: 'Can I pay after?', answer: 'Yes, payment is settled once the visit is finished.' },
        ],
        mainDescription: paragraphs('E2E Testville', 800),
      }),
    });
    console.log(`  after edits  score=${better.body?.data?.score}`);
    if (!(better.body?.data?.score > scored.body?.data?.score)) {
      problems.push(`adding content did not raise the score (${scored.body?.data?.score} -> ${better.body?.data?.score})`);
    }

    // And the same object has to be saveable, not merely scoreable.
    const resaved = await call(`/website/pages/${id}`, token, { method: 'PATCH', body: JSON.stringify(stored) });
    if (resaved.status !== 200) {
      problems.push(`saving a page read straight back returned ${resaved.status}: ${JSON.stringify(resaved.body).slice(0, 200)}`);
    } else if (Number(resaved.body?.data?.page?.priceAmount) !== 1499.5) {
      problems.push(`the price changed on save: ${resaved.body?.data?.page?.priceAmount}`);
    }
  }

  // ── Clean up ──────────────────────────────────────────────────────────────
  for (const id of created) {
    await call(`/website/pages/${id}/permanent`, token, { method: 'DELETE' });
  }
  console.log(`  cleaned up   ${created.length} test page(s)`);

  console.log(problems.length ? `\nPROBLEMS:\n  - ${problems.join('\n  - ')}` : '\nEnd-to-end flow verified.');
  process.exit(problems.length ? 1 : 0);
})().catch((e) => {
  console.error('e2e failed:', e.message);
  process.exit(1);
});
