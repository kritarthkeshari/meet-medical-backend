/**
 * End-to-end check that long-stay discounts belong to each service, through the API.
 *
 *  - an admin creates a service with its own thresholds, and they come back on
 *    the service page for the app to show;
 *  - the public lookup answers per service: the right threshold for the length
 *    of the booking, nothing for a short one, and nothing for a service that
 *    has no rules — a rule on one service never leaks onto another;
 *  - a booking long enough to qualify is actually charged less, by exactly the
 *    service's own amount, and a booking on the service without rules is not;
 *  - editing the service replaces its rules, and removing them all is honoured;
 *  - nonsense rules are refused rather than saved and silently ignored.
 *
 * Everything it creates is deleted again, even when a check fails.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, Role } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();
const PASSWORD = 'LongStay#2026';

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

async function login(identifier: string, password = PASSWORD) {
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

(async () => {
  await retryDb(() => prisma.$queryRaw`SELECT 1`);
  const stamp = rand();
  const hash = await bcrypt.hash(PASSWORD, 10);
  const adminToken = await login('admin@docnity.com', 'admin123');

  // A serviced area around the booking address, made through the admin API so
  // the cached list of areas the booking check reads is refreshed.
  const areaRes = await call('/admin/locations', adminToken, {
    method: 'POST',
    body: JSON.stringify({ name: `E2E Long Stay Area ${stamp}`, city: 'E2E Nagpur', centerLat: 21.1458, centerLng: 79.0882, radiusKm: 25, isActive: true }),
  });
  const area = areaRes.body?.data?.location as { id: string };
  if (!area?.id) throw new Error(`Could not create the test area: ${JSON.stringify(areaRes.body).slice(0, 200)}`);

  const patient = await prisma.user.create({
    data: { name: 'E2E Long Stay Patient', phone: `74${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
    include: { patientProfile: true },
  });

  const serviceIds: string[] = [];

  /** A service bookable any day, at any time, so only the discount is in play. */
  const makeService = async (name: string, durationDiscounts: unknown[]) => {
    const res = await call('/admin/nursing-services', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        name: `${name} ${stamp}`,
        type: 'LONG_TERM',
        description: 'E2E fixture',
        basePrice: 10000,
        isActive: true,
        workingDays: [],
        timeSlots: [],
        slotMinutes: 60,
        minNoticeMinutes: 0,
        serviceLocations: [{ locationId: area.id, basePrice: 10000 }],
        durationDiscounts,
      }),
    });
    const service = res.body?.data?.service;
    if (!service?.id) throw new Error(`Could not create service: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
    serviceIds.push(service.id);
    return { id: service.id as string, res };
  };

  try {
    const patientToken = await login(patient.phone);

    // ── A. Rules are saved with the service ────────────────────────────────
    console.log('\n=== A. An admin sets a service’s own thresholds ===');
    const careful = await makeService('E2E Long-Term Nursing', [
      { minDays: 7, amount: 200, label: 'Week-long saving' },
      { minDays: 15, amount: 500, label: '' },
    ]);
    const savedRules = careful.res.body?.data?.service?.durationDiscounts ?? [];
    check(
      'creating the service saves its two thresholds',
      careful.res.status === 201 && savedRules.length === 2 && Number(savedRules[0].minDays) === 15 && Number(savedRules[0].amount) === 500,
      JSON.stringify(savedRules.map((r: any) => `${r.minDays}d:₹${r.amount}`)),
    );

    // A second service with different rules, and a third with none at all.
    const other = await makeService('E2E Physio Plan', [{ minDays: 7, amount: 1200, label: 'Course saving' }]);
    const plain = await makeService('E2E No-Discount Care', []);

    const page = await call(`/nursing/services/${careful.id}`, null);
    const shown = page.body?.data?.service?.durationDiscounts ?? [];
    check(
      'the service page carries the ladder for the app to show',
      page.status === 200 && shown.length === 2 && shown[0].minDays === 15 && shown[0].label === '15+ day booking discount',
      JSON.stringify(shown),
    );
    const plainPage = await call(`/nursing/services/${plain.id}`, null);
    check('a service without rules says so', (plainPage.body?.data?.service?.durationDiscounts ?? []).length === 0);

    // ── B. The lookup answers per service ──────────────────────────────────
    console.log('\n=== B. The app’s lookup is per service ===');
    const ask = (serviceId: string, days: number) => call(`/nursing/duration-discount?serviceId=${serviceId}&days=${days}`, null);

    const short = await ask(careful.id, 3);
    check('a booking shorter than every threshold gets nothing', short.status === 200 && short.body?.data?.discount === null, JSON.stringify(short.body?.data?.discount));

    const mid = await ask(careful.id, 10);
    check('a 10-day booking gets the 7-day rule', Number(mid.body?.data?.discount?.amount) === 200 && Number(mid.body?.data?.discount?.minDays) === 7, JSON.stringify(mid.body?.data?.discount));

    const long = await ask(careful.id, 40);
    check(
      'a 40-day booking gets only the highest threshold — the rules do not add up',
      Number(long.body?.data?.discount?.amount) === 500 && Number(long.body?.data?.discount?.minDays) === 15,
      JSON.stringify(long.body?.data?.discount),
    );
    check('a blank label falls back to wording the patient can read', long.body?.data?.discount?.label === '15+ day booking discount', `${long.body?.data?.discount?.label}`);

    const otherAsk = await ask(other.id, 40);
    check(
      'the other service keeps its own rule at the same length',
      Number(otherAsk.body?.data?.discount?.amount) === 1200 && Number(otherAsk.body?.data?.discount?.minDays) === 7,
      JSON.stringify(otherAsk.body?.data?.discount),
    );
    const plainAsk = await ask(plain.id, 40);
    check('a service with no rules gets nothing, however long the booking', plainAsk.body?.data?.discount === null, JSON.stringify(plainAsk.body?.data?.discount));

    const noService = await call('/nursing/duration-discount?days=40', null);
    check('asking without naming a service gets nothing — there is no global rule', noService.status === 200 && noService.body?.data?.discount === null, JSON.stringify(noService.body?.data));

    // ── C. A booking is actually charged less ──────────────────────────────
    console.log('\n=== C. What the patient is charged ===');
    const dayKeys = (count: number) =>
      Array.from({ length: count }, (_, i) => new Date(Date.now() + (i + 2) * 86_400_000).toISOString());

    const book = async (serviceId: string, days: number) => {
      const res = await call('/nursing/requests', patientToken, {
        method: 'POST',
        body: JSON.stringify({
          serviceId,
          scheduledAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
          visitDates: dayKeys(days),
          patientDetails: { name: 'E2E Patient', phone: '9876543210', age: 40, gender: 'MALE', mainConcern: 'Care' },
          paymentMethod: 'COD',
          location: { lat: 21.1458, lng: 79.0882, address: '4 Area Road, Nagpur' },
        }),
      });
      const id = res.body?.data?.request?.id ?? res.body?.data?.id;
      if (!id) throw new Error(`Booking failed: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 220)}`);
      const row = await prisma.nursingRequest.findUnique({ where: { id } });
      return { id: id as string, price: Number(row?.estimatedPrice) };
    };

    // Same service, same price, different lengths: the gap is the discount.
    const twoDays = await book(careful.id, 2);
    const twentyDays = await book(careful.id, 20);
    check(
      'a 20-day booking is charged ₹500 less than a 2-day one on the same service',
      twoDays.price - twentyDays.price === 500,
      `₹${twoDays.price} vs ₹${twentyDays.price}`,
    );

    const tenDays = await book(careful.id, 10);
    check('a 10-day booking is charged ₹200 less — its own threshold', twoDays.price - tenDays.price === 200, `₹${twoDays.price} vs ₹${tenDays.price}`);

    const plainShort = await book(plain.id, 2);
    const plainLong = await book(plain.id, 20);
    check(
      'a service without rules charges the same however long the booking',
      plainShort.price === plainLong.price,
      `₹${plainShort.price} vs ₹${plainLong.price}`,
    );

    // ── D. Editing and removing rules ──────────────────────────────────────
    console.log('\n=== D. Editing the service edits its rules ===');
    const edited = await call(`/admin/nursing-services/${careful.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ durationDiscounts: [{ minDays: 15, amount: 900, label: 'Fortnight saving' }] }),
    });
    const editedRules = edited.body?.data?.service?.durationDiscounts ?? [];
    check('saving replaces the whole ladder', edited.status === 200 && editedRules.length === 1 && Number(editedRules[0].amount) === 900, JSON.stringify(editedRules.map((r: any) => `${r.minDays}d:₹${r.amount}`)));

    const afterEdit = await ask(careful.id, 10);
    check('the removed 7-day rule no longer applies', afterEdit.body?.data?.discount === null, JSON.stringify(afterEdit.body?.data?.discount));
    const afterEditLong = await ask(careful.id, 20);
    check('the edited amount is what a 20-day booking now saves', Number(afterEditLong.body?.data?.discount?.amount) === 900, JSON.stringify(afterEditLong.body?.data?.discount));

    const cleared = await call(`/admin/nursing-services/${careful.id}`, adminToken, { method: 'PATCH', body: JSON.stringify({ durationDiscounts: [] }) });
    const stillThere = await prisma.serviceDurationDiscount.count({ where: { nursingServiceId: careful.id } });
    check('clearing the list removes every rule', cleared.status === 200 && stillThere === 0, `${stillThere} left`);

    const untouched = await prisma.serviceDurationDiscount.count({ where: { nursingServiceId: other.id } });
    check('editing one service leaves the other service’s rules alone', untouched === 1, `${untouched}`);

    // ── E. Bad rules are refused ───────────────────────────────────────────
    console.log('\n=== E. Nonsense is refused, not silently dropped ===');
    const zeroDays = await call(`/admin/nursing-services/${other.id}`, adminToken, { method: 'PATCH', body: JSON.stringify({ durationDiscounts: [{ minDays: 0, amount: 100 }] }) });
    check('a threshold of zero days is refused', zeroDays.status === 400, `HTTP ${zeroDays.status} ${msg(zeroDays)}`);

    const freeMoney = await call(`/admin/nursing-services/${other.id}`, adminToken, { method: 'PATCH', body: JSON.stringify({ durationDiscounts: [{ minDays: 7, amount: 0 }] }) });
    check('an amount of zero is refused', freeMoney.status === 400, `HTTP ${freeMoney.status} ${msg(freeMoney)}`);

    const twice = await call(`/admin/nursing-services/${other.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ durationDiscounts: [{ minDays: 7, amount: 100 }, { minDays: 7, amount: 300 }] }),
    });
    check('the same threshold twice is refused', twice.status === 400 && /two long-stay/i.test(msg(twice)), `HTTP ${twice.status} ${msg(twice)}`);

    const survived = await prisma.serviceDurationDiscount.findMany({ where: { nursingServiceId: other.id } });
    check(
      'a refused edit leaves the service’s existing rule untouched',
      survived.length === 1 && Number(survived[0].amount) === 1200,
      survived.map((r) => `${r.minDays}d:₹${r.amount}`).join(', '),
    );

    // ── F. Nothing global is left ──────────────────────────────────────────
    const gone = await call('/admin/duration-discounts', adminToken);
    check('the old global discount list is gone', gone.status === 404, `HTTP ${gone.status}`);
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const requests = await retryDb(() => prisma.nursingRequest.findMany({ where: { patientId: patient.patientProfile!.id }, select: { id: true } }));
      const ids = requests.map((r) => r.id);
      await retryDb(() => prisma.nursingRequestTimeline.deleteMany({ where: { nursingRequestId: { in: ids } } }));
      await retryDb(() => prisma.walletTransaction.deleteMany({ where: { nursingRequestId: { in: ids } } })).catch(() => undefined);
      await retryDb(() => prisma.nursingRequest.deleteMany({ where: { id: { in: ids } } }));
      await retryDb(() => prisma.adminNotification.deleteMany({ where: { entityId: { in: [...ids, ...serviceIds] } } }));
      await retryDb(() => prisma.notification.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.checkoutIntent.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.crmLead.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.user.deleteMany({ where: { id: patient.id } }));
      await retryDb(() => prisma.nursingService.deleteMany({ where: { id: { in: serviceIds } } }));
      await call(`/admin/locations/${area.id}`, adminToken, { method: 'DELETE' });
      console.log(`  removed ${serviceIds.length} services, ${ids.length} booking(s), 1 patient and the test area`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
