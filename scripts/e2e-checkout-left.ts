/**
 * End-to-end check that leaving a booking screen becomes a lead promptly.
 *
 *  - a patient goes four steps into the doctor consultation flow and closes it:
 *    no lead inside the short wait, a lead once it passes — without the long
 *    quiet period;
 *  - leaving and then coming back cancels the "left";
 *  - leaving on the first screen is still not a lead;
 *  - leaving and then booking within the wait converts instead of raising;
 *  - the wait is an admin setting, validated.
 *
 * Time is faked by moving timestamps back. Everything created is removed.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, Role, ServiceType } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();
const PASSWORD = 'CheckoutLeft#2026';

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
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

(async () => {
  await retryDb(() => prisma.$queryRaw`SELECT 1`);
  const stamp = rand();
  const hash = await bcrypt.hash(PASSWORD, 10);
  const adminLogin = await call('/auth/login', null, { method: 'POST', body: JSON.stringify({ email: 'admin@docnity.com', password: 'admin123' }) });
  const adminToken: string = adminLogin.body?.data?.token;
  const originalSettings = await prisma.leadSettings.findUnique({ where: { id: '1' } });

  const users = [];
  for (let i = 0; i < 4; i++) {
    users.push(
      await prisma.user.create({
        data: { name: `E2E Left Patient ${i + 1}`, phone: `75${i}${stamp}`.slice(0, 12), passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
        include: { patientProfile: true },
      }),
    );
  }
  const [leaver, returner, firstScreen, booker] = users;

  const login = async (phone: string) => {
    const r = await call('/auth/login', null, { method: 'POST', body: JSON.stringify({ phone, password: PASSWORD }) });
    return r.body?.data?.token as string;
  };
  const run = () => call('/crm/leads/run-capture', adminToken, { method: 'POST' });
  const leadsOf = (userId: string) => prisma.crmLead.findMany({ where: { userId } });

  const report = (token: string, sessionKey: string, stepIndex: number, name: string, extra: object = {}) =>
    call('/crm/checkout-intents', token, {
      method: 'POST',
      body: JSON.stringify({ sessionKey, serviceType: 'DOCTOR_VISIT', serviceLabel: 'General Physician', flow: 'doctor_consult', step: name, stepIndex, stepCount: 5, ...extra }),
    });
  const backdate = (userId: string, sessionKey: string, minutes: number) =>
    prisma.checkoutIntent.update({
      where: { userId_sessionKey: { userId, sessionKey } },
      data: { lastSeenAt: minutesAgo(minutes), createdAt: minutesAgo(minutes + 1), leftAt: undefined },
    });

  try {
    const s = await call('/crm/leads/settings', adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ captureAbandoned: true, abandonAfterMinutes: 30, leftAfterMinutes: 5, autoAssign: false }),
    });
    check('admin sets a 5-minute wait after leaving', s.status === 200 && s.body?.data?.settings?.leftAfterMinutes === 5, `HTTP ${s.status}`);
    const bad = await call('/crm/leads/settings', adminToken, { method: 'PATCH', body: JSON.stringify({ leftAfterMinutes: 0 }) });
    check('a zero wait is refused', bad.status === 400, `HTTP ${bad.status}`);

    // ── A. Four steps in, then closes the screen ────────────────────────────
    console.log('\n=== A. Leaves the doctor consultation flow ===');
    const tA = await login(leaver.phone);
    const sA = `e2e-left-a-${stamp}`;
    await report(tA, sA, 1, 'Patient details');
    await report(tA, sA, 2, 'Symptoms');
    await report(tA, sA, 3, 'Address & time', { amount: 699, city: 'Delhi' });
    await report(tA, sA, 4, 'Finding a doctor', { amount: 699 });
    const left = await report(tA, sA, 4, 'Finding a doctor', { amount: 699, left: true });
    const intentA = await prisma.checkoutIntent.findUnique({ where: { userId_sessionKey: { userId: leaver.id, sessionKey: sA } } });
    check('the app reports leaving, and it is recorded', left.status === 202 && !!intentA?.leftAt, `HTTP ${left.status} leftAt=${intentA?.leftAt?.toISOString()}`);

    await run();
    check('no lead inside the 5-minute wait', (await leadsOf(leaver.id)).length === 0);

    await prisma.checkoutIntent.update({ where: { id: intentA!.id }, data: { leftAt: minutesAgo(6), lastSeenAt: minutesAgo(6) } });
    await run();
    const leadsA = await leadsOf(leaver.id);
    check(
      'a lead 6 minutes after leaving — without waiting the 30-minute quiet period',
      leadsA.length === 1 && leadsA[0].trigger === 'CHECKOUT_ABANDONED' && leadsA[0].lastStep === 'Finding a doctor' && leadsA[0].stepIndex === 4,
      leadsA.map((l) => `${l.trigger} ${l.lastStep} ${l.stepIndex}/${l.stepCount}`).join(', '),
    );

    // ── B. Leaves, then comes back ──────────────────────────────────────────
    console.log('\n=== B. Leaves and comes back ===');
    const tB = await login(returner.phone);
    const sB = `e2e-left-b-${stamp}`;
    await report(tB, sB, 2, 'Symptoms');
    await report(tB, sB, 2, 'Symptoms', { left: true });
    await report(tB, sB, 3, 'Address & time');
    const intentB = await prisma.checkoutIntent.findUnique({ where: { userId_sessionKey: { userId: returner.id, sessionKey: sB } } });
    check('coming back clears the left mark', intentB?.leftAt === null, `leftAt=${intentB?.leftAt}`);
    await prisma.checkoutIntent.update({ where: { id: intentB!.id }, data: { lastSeenAt: minutesAgo(10) } });
    await run();
    check('no lead while they are still inside the long quiet period', (await leadsOf(returner.id)).length === 0);

    // ── C. Leaves on the first screen ───────────────────────────────────────
    console.log('\n=== C. Leaves on the first screen ===');
    const tC = await login(firstScreen.phone);
    const sC = `e2e-left-c-${stamp}`;
    await report(tC, sC, 1, 'Patient details', { left: true });
    await prisma.checkoutIntent.update({
      where: { userId_sessionKey: { userId: firstScreen.id, sessionKey: sC } },
      data: { leftAt: minutesAgo(6), lastSeenAt: minutesAgo(6) },
    });
    await run();
    const intentC = await prisma.checkoutIntent.findUnique({ where: { userId_sessionKey: { userId: firstScreen.id, sessionKey: sC } } });
    check('leaving on the first screen is not a lead', (await leadsOf(firstScreen.id)).length === 0 && intentC?.status === 'DISMISSED', `${intentC?.status}`);

    // ── D. Leaves, then books within the wait ───────────────────────────────
    console.log('\n=== D. Leaves, then books ===');
    const tD = await login(booker.phone);
    const sD = `e2e-left-d-${stamp}`;
    await report(tD, sD, 3, 'Address & time');
    await report(tD, sD, 3, 'Address & time', { left: true });
    await prisma.checkoutIntent.update({
      where: { userId_sessionKey: { userId: booker.id, sessionKey: sD } },
      data: { leftAt: minutesAgo(6), lastSeenAt: minutesAgo(6), createdAt: minutesAgo(8) },
    });
    await prisma.serviceBooking.create({
      data: { patientId: booker.patientProfile!.id, serviceType: ServiceType.DOCTOR_VISIT, scheduledAt: new Date(Date.now() + 86_400_000), startLocationLat: 0, startLocationLng: 0, amount: 699, paymentMethod: 'COD' },
    });
    await run();
    const intentD = await prisma.checkoutIntent.findUnique({ where: { userId_sessionKey: { userId: booker.id, sessionKey: sD } } });
    check('booking after leaving closes the checkout instead of raising a lead', (await leadsOf(booker.id)).length === 0 && intentD?.status === 'COMPLETED', `${intentD?.status}`);

    void backdate;
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const ids = users.map((u) => u.id);
      const patientIds = users.map((u) => u.patientProfile!.id);
      const leads = await retryDb(() => prisma.crmLead.findMany({ where: { userId: { in: ids } }, select: { id: true } }));
      const bookings = await retryDb(() => prisma.serviceBooking.findMany({ where: { patientId: { in: patientIds } }, select: { id: true } }));
      await retryDb(() => prisma.adminNotification.deleteMany({ where: { entityId: { in: [...leads.map((l) => l.id), ...bookings.map((b) => b.id)] } } }));
      await retryDb(() => prisma.crmLead.deleteMany({ where: { userId: { in: ids } } }));
      await retryDb(() => prisma.checkoutIntent.deleteMany({ where: { userId: { in: ids } } }));
      await retryDb(() => prisma.serviceBooking.deleteMany({ where: { patientId: { in: patientIds } } }));
      await retryDb(() => prisma.notification.deleteMany({ where: { userId: { in: ids } } }));
      await retryDb(() => prisma.user.deleteMany({ where: { id: { in: ids } } }));
      if (originalSettings) {
        const { id, updatedAt, ...rest } = originalSettings;
        await retryDb(() => prisma.leadSettings.update({ where: { id }, data: rest }));
      }
      console.log(`  removed ${ids.length} patients, ${leads.length} leads, ${bookings.length} booking(s); settings restored`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
