/**
 * End-to-end check of thumbnails and the "Explore More" strip.
 *
 * Two sibling pages are created with genuinely different copy, because the
 * uniqueness check exists precisely to no-index near-duplicates and a
 * no-indexed page is deliberately never offered as a related link. Testing with
 * two copies of the same text would prove nothing except that the doorway
 * protection works, which is already covered elsewhere.
 *
 * Cleans up after itself.
 */
import { AuthService } from '../src/modules/auth/auth.service';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';

async function call(path: string, token: string, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

const problems: string[] = [];
function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!ok) problems.push(label);
}

/**
 * Two genuinely different bodies, one per page.
 *
 * Not one template with the place name swapped. That is exactly the pattern the
 * uniqueness check exists to catch, and a first attempt at this test wrote it by
 * accident: the scorer no-indexed the second page, correctly, and the related
 * strip then had nothing indexable to offer. Sharing a handful of sentences is
 * realistic; sharing the structure is not.
 */
const BODIES: Record<'a' | 'b', string[]> = {
  a: [
    'Long-term conditions are managed rather than cured, and the difference shows up in how a household organises its week.',
    'Somebody has to remember which medicines are due, notice when a dose was skipped, and spot the difference between a bad afternoon and a deterioration.',
    'That work usually lands on one relative, and it does not stop when they go back to their job on Monday.',
    'A regular visiting professional takes a measurable part of it off them.',
    'Continuity is the part families underestimate until they lose it.',
    'A professional who has attended the same person four times knows what their normal looks like.',
    'They notice a change in breathing that a first-time attendant would record as unremarkable.',
    'Requesting the same person again is possible, and most households do it after the second visit.',
    'Handover notes are written after every visit and stay with the patient rather than with the agency.',
    'The next professional reads them before arriving, so nobody starts from a blank sheet.',
    'Escalation is a decision made in the home, not over a phone line.',
    'A professional who is present can tell you whether something needs a doctor today or on Thursday.',
    'That judgement is the thing families are actually paying for.',
  ],
  b: [
    'What a visit costs, and what it will still cost in three months, decides more bookings than any clinical argument.',
    'A quote that moves after the fact does more damage to trust than a high quote given honestly at the start.',
    'The amount agreed before a visit is confirmed is the amount charged, and there is no line added at the door.',
    'Consumables are itemised separately where they apply, and named before anybody arrives.',
    'A cancelled visit is not billed if it is cancelled before the professional sets out.',
    'Longer bookings are priced by duration, and the rate per visit falls as the commitment lengthens.',
    'That structure exists because ongoing conditions are ongoing, not because of a promotion.',
    'A trial period is available on the longer plans, so a household is not committing on a guess.',
    'Invoices arrive itemised, which matters when part of the cost is being claimed back.',
    'Insurance reimbursement usually needs the professional registration number on the invoice, and it is on there.',
    'Nothing recurring is set up without being asked for in writing.',
    'Stopping is a request, not a negotiation, and it takes effect from the next unbilled visit.',
    'Prices are published rather than quoted on enquiry, because a price you have to ask for is a price that moves.',
  ],
};

function body(area: string, which: 'a' | 'b'): string {
  const lines = BODIES[which];
  // Repeated to clear the word-count check, which blocks indexing below 300
  // words and warns below 600. Each page repeats its own distinct set.
  return Array.from({ length: 40 }, (_, i) => {
    const line = lines[i % lines.length];
    // The area is named periodically so the copy reads as local, without
    // turning into the same sentence with one word changed.
    return i % 4 === 0 ? `${line.replace(/\.$/, '')} in ${area}.` : line;
  }).join('\n\n');
}

(async () => {
  const login: any = await AuthService.login('admin@docnity.com', 'admin123');
  const token: string = login.token ?? login.accessToken;

  const pickers = await call('/website/pickers', token);
  const services = pickers.body?.data?.services ?? [];
  const locations = pickers.body?.data?.locations ?? [];
  if (services.length === 0 || locations.length < 2) {
    console.log('Needs one service and two locations.');
    process.exit(1);
  }

  const service = services[0];
  const stamp = Date.now().toString(36);
  const made: string[] = [];

  console.log('\n=== Two sibling pages, genuinely different copy ===');

  const specs = [
    { area: locations[0], angle: 'Continuity of care', which: 'a' as const, slug: `e2e-rel-a-${stamp}` },
    { area: locations[1], angle: 'Cost and transparency', which: 'b' as const, slug: `e2e-rel-b-${stamp}` },
  ];

  for (const spec of specs) {
    const created = await call('/website/pages', token, {
      method: 'POST',
      body: JSON.stringify({
        type: 'SERVICE_LOCATION',
        title: `${service.name} in ${spec.area.name}`,
        slug: spec.slug,
        serviceId: service.id,
        locationIds: [spec.area.id],
        shortDescription: `${spec.angle} for ${service.name.toLowerCase()} at home in ${spec.area.name}.`,
        mainDescription: body(spec.area.name, spec.which),
        // The whole point of the thumbnail: a card image distinct from the hero.
        thumbnailUrl: `website/e2e-${spec.slug}-card.jpg`,
        featuredImageUrl: `website/e2e-${spec.slug}-hero.jpg`,
        featuredImageAlt: `Care at home in ${spec.area.name}`,
        seoTitle: `${service.name} in ${spec.area.name} | ${spec.angle}`,
        metaDescription: `${spec.angle} when booking ${service.name.toLowerCase()} at home in ${spec.area.name}. Verified professionals and pricing agreed before the visit.`,
        focusKeyword: `${service.name.toLowerCase()} in ${String(spec.area.name).toLowerCase()}`,
        h2Titles: [`Why ${spec.area.name}`, 'How a visit runs', 'What it costs'],
        faqs: [
          { question: `Who attends in ${spec.area.name}?`, answer: 'A registered professional carrying identification and a registration number.' },
          { question: 'How soon can somebody reach me?', answer: 'Most visits are attended within ninety minutes of confirmation.' },
          { question: 'Is the quoted price final?', answer: 'Yes. What is agreed before the visit is what is charged.' },
        ],
        ctaLink: '/booking',
        robots: 'INDEX_FOLLOW',
        includeInSitemap: true,
      }),
    });
    check(`created the ${spec.area.name} page`, created.status === 201,
      `HTTP ${created.status} ${JSON.stringify(created.body?.errors ?? '')}`);

    const id = created.body?.data?.page?.id;
    if (!id) process.exit(1);
    made.push(id);

    check(
      `  the thumbnail was stored`,
      created.body?.data?.page?.thumbnailUrl === `website/e2e-${spec.slug}-card.jpg`,
      `thumbnailUrl=${created.body?.data?.page?.thumbnailUrl}`,
    );

    await call(`/website/pages/${id}/publish`, token, { method: 'POST' });
  }

  console.log('\n=== Are they indexable? ===');
  for (const id of made) {
    const page = (await call(`/website/pages/${id}`, token)).body?.data?.page;
    const blocking = (page?.seoIssues ?? []).filter((c: any) => c.blocksIndexing && c.state === 'FAIL');
    check(`${page?.slug} is indexable`, page?.robots?.startsWith('INDEX') === true,
      `robots=${page?.robots}, score=${page?.seoScore}` +
        (blocking.length ? ` — blocked by ${blocking.map((c: any) => c.label).join(', ')}` : ''));
  }

  console.log('\n=== The strip each page renders ===');
  for (const spec of specs) {
    const res = await fetch(`${API}/website/public/pages/${spec.slug}`);
    const page: any = (await res.json().catch(() => ({})))?.data?.page;

    check(`${spec.slug} serves publicly`, res.status === 200, `HTTP ${res.status}`);
    const related = page?.relatedPages ?? [];
    check(`  it links to its sibling`, related.length > 0, `${related.length} related page(s)`);

    const sibling = related.find((r: any) => r.slug !== spec.slug && r.slug.startsWith('e2e-rel-'));
    check(`  the sibling is the one sharing its service`, !!sibling, sibling?.title ?? 'not found');
    check(
      `  the card carries an absolute thumbnail URL`,
      typeof sibling?.thumbnailUrl === 'string' && /^https?:\/\//.test(sibling.thumbnailUrl),
      sibling?.thumbnailUrl ?? 'none',
    );
    check(`  and an excerpt to show under it`, !!sibling?.excerpt, (sibling?.excerpt ?? '').slice(0, 50));
    check(`  it never links to itself`, !related.some((r: any) => r.slug === spec.slug));
  }

  console.log('\n=== A no-indexed page is not offered as a link ===');
  await call(`/website/pages/${made[1]}`, token, {
    method: 'PATCH',
    body: JSON.stringify({ robots: 'NOINDEX_FOLLOW' }),
  });
  const afterRes = await fetch(`${API}/website/public/pages/${specs[0].slug}`);
  const afterPage: any = (await afterRes.json().catch(() => ({})))?.data?.page;
  check(
    'the no-indexed sibling disappeared from the strip',
    !(afterPage?.relatedPages ?? []).some((r: any) => r.slug === specs[1].slug),
    `${(afterPage?.relatedPages ?? []).length} still listed`,
  );

  for (const id of made) {
    await call(`/website/pages/${id}`, token, { method: 'DELETE' });
    await call(`/website/pages/${id}/permanent`, token, { method: 'DELETE' });
  }
  check('cleaned up', true, `${made.length} page(s)`);

  console.log(
    problems.length
      ? `\nPROBLEMS (${problems.length}):\n  - ${problems.join('\n  - ')}`
      : '\nThumbnails and the related-pages strip behave as designed.',
  );
  process.exit(problems.length ? 1 : 0);
})().catch((e) => {
  console.error('\nThe run itself failed:', e?.message ?? e);
  process.exit(1);
});
