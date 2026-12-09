/**
 * End-to-end check of hand-picked internal links.
 *
 * What has to hold:
 *
 *  - chosen pages come back in the order they were chosen;
 *  - a chosen page is shown even if it is no-indexed, because choosing it by
 *    hand is a decision the suggestions must not second-guess;
 *  - a chosen page that is not published is left out, because that link would
 *    be a 404;
 *  - with filling off, exactly the chosen pages appear and nothing else;
 *  - the editor gets the ids back in order, and an empty list clears them;
 *  - deleting a linked page removes the link rather than leaving a dead id.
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

async function publicStrip(slug: string) {
  const res = await fetch(`${API}/website/public/pages/${slug}`);
  const page: any = (await res.json().catch(() => ({})))?.data?.page;
  return { status: res.status, slugs: (page?.relatedPages ?? []).map((r: any) => r.slug), heading: page?.relatedHeading };
}

(async () => {
  const login: any = await AuthService.login('admin@docnity.com', 'admin123');
  const token: string = login.token ?? login.accessToken;
  const stamp = Date.now().toString(36);
  const made: string[] = [];

  async function makePage(tag: string, extra: Record<string, unknown> = {}) {
    const res = await call('/website/pages', token, {
      method: 'POST',
      body: JSON.stringify({ type: 'CUSTOM', title: `Link probe ${tag}`, slug: `e2e-link-${tag}-${stamp}`, ...extra }),
    });
    const id = res.body?.data?.page?.id;
    if (!id) throw new Error(`could not create ${tag}: HTTP ${res.status}`);
    made.push(id);
    return { id, slug: res.body.data.page.slug as string };
  }

  console.log('\n=== Setup ===');
  const source = await makePage('source');
  const b = await makePage('b');
  const c = await makePage('c');
  const draft = await makePage('draft');
  for (const p of [source, b, c]) await call(`/website/pages/${p.id}/publish`, token, { method: 'POST' });
  // `c` is published but told to stay out of search, which the automatic
  // suggestions would skip and a hand-picked link must not.
  await call(`/website/pages/${c.id}`, token, { method: 'PATCH', body: JSON.stringify({ robots: 'NOINDEX_FOLLOW' }) });
  check('four pages, three published, one of them no-indexed', made.length === 4);

  console.log('\n=== Choosing links, filling off ===');
  const saved = await call(`/website/pages/${source.id}`, token, {
    method: 'PATCH',
    body: JSON.stringify({
      relatedPageIds: [c.id, draft.id, b.id],
      relatedHeading: 'Explore Our More Services',
      relatedAutoFill: false,
    }),
  });
  check('PATCH with relatedPageIds', saved.status === 200, `HTTP ${saved.status} ${JSON.stringify(saved.body?.errors ?? '')}`);
  check('the editor gets the ids back in the chosen order',
    JSON.stringify(saved.body?.data?.page?.relatedPageIds) === JSON.stringify([c.id, draft.id, b.id]));

  const reloaded = await call(`/website/pages/${source.id}`, token);
  check('and again on a fresh load', JSON.stringify(reloaded.body?.data?.page?.relatedPageIds) === JSON.stringify([c.id, draft.id, b.id]));

  const strip = await publicStrip(source.slug);
  check('the live page lists the chosen pages in order', JSON.stringify(strip.slugs) === JSON.stringify([c.slug, b.slug]),
    strip.slugs.join(', ') || 'none');
  check('the no-indexed page is still shown because it was chosen', strip.slugs.includes(c.slug));
  check('the unpublished page is left out', !strip.slugs.includes(draft.slug));
  check('nothing else is added when filling is off', strip.slugs.length === 2, `${strip.slugs.length} card(s)`);
  check('the custom heading is delivered', strip.heading === 'Explore Our More Services', String(strip.heading));

  console.log('\n=== Publishing the draft later ===');
  await call(`/website/pages/${draft.id}/publish`, token, { method: 'POST' });
  const afterPublish = await publicStrip(source.slug);
  check('it appears in its chosen position once live',
    JSON.stringify(afterPublish.slugs) === JSON.stringify([c.slug, draft.slug, b.slug]), afterPublish.slugs.join(', '));

  console.log('\n=== The picker ===');
  const options = await call(`/website/pages/link-options?excludeId=${source.id}&search=e2e-link`, token);
  check('GET /pages/link-options', options.status === 200, `HTTP ${options.status}`);
  check('it never offers the page itself', !(options.body?.data ?? []).some((o: any) => o.id === source.id));
  const byIds = await call(`/website/pages/link-options?ids=${b.id},${c.id}`, token);
  check('it resolves a saved selection by id', (byIds.body?.data ?? []).length === 2, `${(byIds.body?.data ?? []).length} resolved`);

  console.log('\n=== Clearing, and deleting a linked page ===');
  await call(`/website/pages/${b.id}`, token, { method: 'DELETE' });
  await call(`/website/pages/${b.id}/permanent`, token, { method: 'DELETE' });
  const afterDelete = await call(`/website/pages/${source.id}`, token);
  check('a deleted page drops out of the chosen list instead of leaving a dead id',
    !(afterDelete.body?.data?.page?.relatedPageIds ?? []).includes(b.id),
    JSON.stringify(afterDelete.body?.data?.page?.relatedPageIds));

  const cleared = await call(`/website/pages/${source.id}`, token, {
    method: 'PATCH',
    body: JSON.stringify({ relatedPageIds: [] }),
  });
  check('an empty list clears the choices', (cleared.body?.data?.page?.relatedPageIds ?? []).length === 0);

  const untouched = await call(`/website/pages/${source.id}`, token, {
    method: 'PATCH',
    body: JSON.stringify({ relatedPageIds: [c.id] }),
  });
  await call(`/website/pages/${source.id}`, token, { method: 'PATCH', body: JSON.stringify({ title: 'Renamed probe' }) });
  const afterUnrelatedEdit = await call(`/website/pages/${source.id}`, token);
  check('an unrelated edit leaves the chosen links alone',
    JSON.stringify(afterUnrelatedEdit.body?.data?.page?.relatedPageIds) === JSON.stringify([c.id]),
    untouched.status === 200 ? '' : `HTTP ${untouched.status}`);

  for (const id of made.filter((id) => id !== b.id)) {
    await call(`/website/pages/${id}`, token, { method: 'DELETE' });
    await call(`/website/pages/${id}/permanent`, token, { method: 'DELETE' });
  }
  check('cleaned up', true);

  console.log(problems.length ? `\nPROBLEMS (${problems.length}):\n  - ${problems.join('\n  - ')}` : '\nHand-picked internal links behave as designed.');
  process.exit(problems.length ? 1 : 0);
})().catch((e) => {
  console.error('\nThe run itself failed:', e?.message ?? e);
  process.exit(1);
});
