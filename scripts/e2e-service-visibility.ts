/**
 * End-to-end check of which services a patient is shown, through the API.
 *
 * The catalogue lists everything and marks what cannot be booked where the
 * patient is, rather than hiding it: "not available in your area" against a
 * real service tells a patient something, while a list that quietly omits it
 * looks empty or broken.
 *
 *  - every active service comes back whatever the address, flagged available
 *    or not;
 *  - a service published in an area is available inside it and not outside;
 *  - a service with no area at all is never available anywhere;
 *  - what can be booked is listed first;
 *  - the service page says the same, so it can withhold the booking button;
 *  - the catalogue carries the area links, so the admin screen can flag a
 *    service no patient can reach.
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
  if (!token) throw new Error(`Login failed: ${JSON.stringify(r.body).slice(0, 200)}`);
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

(async () => {
  await retryDb(() => prisma.$queryRaw`SELECT 1`);
  const stamp = rand();
  const adminToken = await login('admin@docnity.com', 'admin123');

  // Somewhere with nothing else near it, so other areas cannot muddy the result.
  const inside = { lat: 26.2389, lng: 73.0243 }; // Jodhpur
  const outside = { lat: 13.0827, lng: 80.2707 }; // Chennai, ~1,500 km away

  const areaRes = await call('/admin/locations', adminToken, {
    method: 'POST',
    body: JSON.stringify({ name: `E2E Visible Area ${stamp}`, city: 'E2E Jodhpur', centerLat: inside.lat, centerLng: inside.lng, radiusKm: 20, isActive: true }),
  });
  const area = areaRes.body?.data?.location as { id: string };
  if (!area?.id) throw new Error(`Could not create the test area: ${JSON.stringify(areaRes.body).slice(0, 200)}`);

  const serviceIds: string[] = [];
  const make = async (name: string, serviceLocations: unknown[]) => {
    const res = await call('/admin/nursing-services', adminToken, {
      method: 'POST',
      body: JSON.stringify({ name: `${name} ${stamp}`, type: 'QUICK', basePrice: 799, isActive: true, serviceLocations }),
    });
    const id = res.body?.data?.service?.id;
    if (id) serviceIds.push(id);
    return id as string;
  };

  try {
    console.log('\n=== A. A service published in an area ===');
    const published = await make('E2E Published Injection', [{ locationId: area.id, basePrice: 799 }]);
    const unpublished = await make('E2E Orphan Wound Care', []);
    check('both services are created', !!published && !!unpublished);

    const names = (list: any[]) => list.map((s: any) => s.name);
    const atInside = await call(`/nursing/services?lat=${inside.lat}&lng=${inside.lng}`, null);
    const here = (atInside.body?.data?.services ?? []) as any[];
    const insidePublished = here.find((x: any) => x.id === published);
    check(
      'inside its area, the published service is listed and available',
      atInside.status === 200 && insidePublished?.isAvailableHere === true,
      `${here.length} service(s) listed there`,
    );

    console.log('\n=== B. Shown, not hidden ===');
    const insideOrphan = here.find((x: any) => x.id === unpublished);
    check(
      'a service with no serviced area is still listed, marked unavailable',
      !!insideOrphan && insideOrphan.isAvailableHere === false,
      insideOrphan ? `isAvailableHere=${insideOrphan.isAvailableHere}` : 'missing from the list',
    );

    const atOutside = await call(`/nursing/services?lat=${outside.lat}&lng=${outside.lng}`, null);
    const far = (atOutside.body?.data?.services ?? []) as any[];
    const farPublished = far.find((x: any) => x.id === published);
    check(
      'far outside the area, the same service is listed but not available',
      !!farPublished && farPublished.isAvailableHere === false,
      farPublished ? `isAvailableHere=${farPublished.isAvailableHere}` : 'missing from the list',
    );
    check(
      'nothing is dropped from the catalogue by being out of area',
      far.length === here.length && far.length >= 2,
      `${here.length} here, ${far.length} far away`,
    );

    const firstUnavailable = here.findIndex((x: any) => !x.isAvailableHere);
    const lastAvailable = here.map((x: any) => x.isAvailableHere).lastIndexOf(true);
    check(
      'what can be booked here is listed first',
      firstUnavailable === -1 || lastAvailable < firstUnavailable,
      `last available at ${lastAvailable}, first unavailable at ${firstUnavailable}`,
    );

    const detail = await call(`/nursing/services/${unpublished}?lat=${inside.lat}&lng=${inside.lng}`, null);
    check(
      'the service page says the same, so it can withhold the booking button',
      detail.status === 200 && detail.body?.data?.service?.isAvailableHere === false,
      `HTTP ${detail.status} isAvailableHere=${detail.body?.data?.service?.isAvailableHere}`,
    );

    console.log('\n=== C. What the admin is shown ===');
    const catalogue = await call('/nursing/services', null);
    const all = catalogue.body?.data?.services ?? [];
    check(
      'with no address given, nothing is marked unavailable',
      all.every((x: any) => x.isAvailableHere === true),
      `${all.filter((x: any) => !x.isAvailableHere).length} marked unavailable`,
    );
    check(
      'the catalogue returns both, so the admin list is complete',
      names(all).some((n: string) => n.includes('E2E Published Injection')) &&
        names(all).some((n: string) => n.includes('E2E Orphan Wound Care')),
      `${all.length} services`,
    );

    const orphan = all.find((s: any) => s.id === unpublished);
    const linked = all.find((s: any) => s.id === published);
    check(
      'and carries the area links, so an unreachable service can be flagged',
      Array.isArray(orphan?.serviceLocations) &&
        orphan.serviceLocations.length === 0 &&
        (linked?.serviceLocations ?? []).length === 1,
      `orphan ${orphan?.serviceLocations?.length} link(s), published ${linked?.serviceLocations?.length}`,
    );

    console.log('\n=== D. Linking an area makes it appear ===');
    await call(`/admin/nursing-services/${unpublished}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ serviceLocations: [{ locationId: area.id, basePrice: 650 }] }),
    });
    const afterLink = await call(`/nursing/services?lat=${inside.lat}&lng=${inside.lng}`, null);
    const nowShown = (afterLink.body?.data?.services ?? []).find((s: any) => s.id === unpublished);
    check(
      'linking an area turns the tag into a bookable service, at that area’s price',
      !!nowShown && nowShown.isAvailableHere === true && Number(nowShown.basePrice) === 650,
      `${nowShown ? `available=${nowShown.isAvailableHere} ₹${nowShown.basePrice}` : 'missing'}`,
    );
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      await retryDb(() => prisma.serviceLocation.deleteMany({ where: { nursingServiceId: { in: serviceIds } } }));
      await retryDb(() => prisma.nursingService.deleteMany({ where: { id: { in: serviceIds } } }));
      await call(`/admin/locations/${area.id}`, adminToken, { method: 'DELETE' });
      console.log(`  removed ${serviceIds.length} services and the test area`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
