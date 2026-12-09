/**
 * End-to-end check of page analytics, using the exact requests the browser
 * makes: the beacon the public page fires, then the admin screen's read.
 *
 * The whole feature was inert until now — nothing on the site ever called the
 * view endpoint, so the admin screen could only ever show zeros. This proves
 * the loop is closed, which a unit test of either half would not.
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const login: any = await AuthService.login('admin@docnity.com', 'admin123');
  const token: string = login.token ?? login.accessToken;

  const pickers = await call('/website/pickers', token);
  const service = pickers.body?.data?.services?.[0];
  const location = pickers.body?.data?.locations?.[0];
  if (!service || !location) {
    console.log('Needs a service and a location to point a page at.');
    process.exit(1);
  }

  const slug = `e2e-analytics-${Date.now().toString(36)}`;

  console.log('\n=== Setup ===');
  const created = await call('/website/pages', token, {
    method: 'POST',
    body: JSON.stringify({
      type: 'SERVICE_LOCATION',
      title: `Analytics probe ${slug}`,
      slug,
      serviceId: service.id,
      locationIds: [location.id],
    }),
  });
  check('created a page', created.status === 201, `HTTP ${created.status}`);
  const pageId: string = created.body?.data?.page?.id;
  if (!pageId) process.exit(1);

  await call(`/website/pages/${pageId}/publish`, token, { method: 'POST' });

  // ── The beacon. Unauthenticated on purpose: a visitor has no session. ──
  console.log('\n=== The beacon a visitor fires ===');
  const views = [
    { unique: true, source: 'google', device: 'mobile' },
    { unique: false, source: 'google', device: 'mobile' },
    { unique: true, source: 'direct', device: 'desktop' },
    { unique: true, source: 'social', device: 'tablet' },
  ];

  for (const v of views) {
    const res = await fetch(`${API}/website/public/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, ...v }),
    });
    if (res.status !== 202) check(`POST /public/view (${v.source})`, false, `HTTP ${res.status}`);
  }
  check('every beacon was accepted', true, `${views.length} sent`);

  // The endpoint answers before it writes, so give the write a moment.
  await sleep(1200);

  // ── The admin screen's read ────────────────────────────────────────────
  console.log('\n=== What the analytics screen reads ===');
  const from = new Date(Date.now() - 29 * 86400000).toISOString();
  const to = new Date().toISOString();
  const analytics = await call(
    `/website/pages/${pageId}/analytics?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    token,
  );
  check('GET /pages/:id/analytics', analytics.status === 200, `HTTP ${analytics.status}`);

  const d = analytics.body?.data;
  check('it names the page it is reporting on', d?.page?.slug === slug, `slug=${d?.page?.slug}`);
  check('views were counted', d?.totals?.views === views.length, `${d?.totals?.views} of ${views.length}`);
  check(
    'unique visitors were counted separately from views',
    d?.totals?.uniqueVisitors === views.filter((v) => v.unique).length,
    `${d?.totals?.uniqueVisitors} unique`,
  );
  check('today appears in the series', (d?.series ?? []).length === 1, `${(d?.series ?? []).length} day(s)`);
  check('sources were bucketed', d?.sources?.google === 2 && d?.sources?.direct === 1,
    JSON.stringify(d?.sources));
  check('devices were bucketed', d?.devices?.mobile === 2 && d?.devices?.tablet === 1,
    JSON.stringify(d?.devices));

  // ── Clean up ───────────────────────────────────────────────────────────
  await call(`/website/pages/${pageId}`, token, { method: 'DELETE' });
  const purged = await call(`/website/pages/${pageId}/permanent`, token, { method: 'DELETE' });
  check('cleaned up', purged.status === 200, `HTTP ${purged.status}`);

  console.log(
    problems.length
      ? `\nPROBLEMS (${problems.length}):\n  - ${problems.join('\n  - ')}`
      : '\nA visit recorded on the public page reaches the admin analytics screen.',
  );
  process.exit(problems.length ? 1 : 0);
})().catch((e) => {
  console.error('\nThe run itself failed:', e?.message ?? e);
  process.exit(1);
});
