/**
 * End-to-end check that providers are taken out of service, never deleted.
 *
 *  - deleting a provider is refused, and the account is still there;
 *  - the raw status switch is refused for providers, so every change goes
 *    through an action with a reason;
 *  - Unpublish: hidden from patients, cannot be booked or go online, but can
 *    still sign in; Publish brings them back;
 *  - Suspend: cannot sign in (told the reason), existing sessions stop working,
 *    and a suspension with an end date lifts itself once it passes;
 *  - Deactivate / Activate;
 *  - every action is recorded, and the provider is notified.
 *
 * Everything it creates is deleted again, even when a check fails.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, Role } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();
const PASSWORD = 'Availability#2026';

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

(async () => {
  await retryDb(() => prisma.$queryRaw`SELECT 1`);
  const stamp = rand();
  const hash = await bcrypt.hash(PASSWORD, 10);

  const adminLogin = await call('/auth/login', null, { method: 'POST', body: JSON.stringify({ email: 'admin@docnity.com', password: 'admin123' }) });
  const adminToken: string = adminLogin.body?.data?.token ?? adminLogin.body?.token;

  const areaRes = await call('/admin/locations', adminToken, {
    method: 'POST',
    body: JSON.stringify({ name: `E2E Avail Area ${stamp}`, city: 'E2E Surat', centerLat: 21.1702, centerLng: 72.8311, radiusKm: 20, isActive: true }),
  });
  const areaId: string = areaRes.body?.data?.location?.id;

  const patient = await prisma.user.create({
    data: { name: 'E2E Avail Patient', phone: `74${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
  });

  const doctorEmail = `avail.${stamp}@e2e.docnity.test`;
  const created = await call('/admin/staff', adminToken, {
    method: 'POST',
    body: JSON.stringify({
      name: `E2E Dr Availability ${stamp}`,
      phone: `73${stamp}`,
      email: doctorEmail,
      type: 'DOCTOR',
      password: PASSWORD,
      consultationFee: 800,
      isOnline: true,
      verificationStatus: 'APPROVED',
    }),
  });
  const doctorUserId: string = created.body?.data?.user?.id ?? '';
  const doctorStaffId: string = created.body?.data?.user?.staffProfile?.id ?? '';

  const doctorLogin = () =>
    call('/partner/doctor/auth/login', null, { method: 'POST', body: JSON.stringify({ email: doctorEmail, password: PASSWORD }) });
  const patientLogin = await call('/auth/login', null, { method: 'POST', body: JSON.stringify({ phone: `74${stamp}`, password: PASSWORD }) });
  const patientToken: string = patientLogin.body?.data?.token ?? patientLogin.body?.token;
  const act = (body: object) =>
    call(`/admin/providers/${doctorUserId}/availability`, adminToken, { method: 'POST', body: JSON.stringify(body) });
  const listed = async () => {
    const r = await call('/doctor?includeOffline=true&limit=500', null);
    return (r.body?.data?.doctors ?? []).some((d: any) => d.id === doctorStaffId);
  };
  const book = () =>
    call('/bookings', patientToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceType: 'DOCTOR_VISIT',
        scheduledAt: new Date(Date.now() + 30 * 3_600_000).toISOString(),
        startLocationLat: 21.1702,
        startLocationLng: 72.8311,
        staffId: doctorStaffId,
        amount: 800,
        paymentMethod: 'COD',
      }),
    });

  try {
    check('test doctor created', created.status === 201 && !!doctorStaffId && !!areaId, `HTTP ${created.status}`);
    const first = await doctorLogin();
    const doctorToken: string = first.body?.data?.token;
    check('doctor can sign in', first.status === 200 && !!doctorToken, `HTTP ${first.status} ${first.body?.message ?? ''}`);

    // ── A. No deleting ─────────────────────────────────────────────────────
    console.log('\n=== A. Providers cannot be deleted ===');
    const del = await call(`/admin/users/${doctorUserId}`, adminToken, { method: 'DELETE' });
    const stillThere = await prisma.user.findUnique({ where: { id: doctorUserId } });
    check('deleting a provider is refused', del.status === 403 && /cannot be deleted/i.test(del.body?.message ?? ''), `HTTP ${del.status} ${del.body?.message}`);
    check('the provider account is untouched', !!stillThere);

    const rawStatus = await call(`/admin/users/${doctorUserId}/verify`, adminToken, { method: 'POST', body: JSON.stringify({ status: 'INACTIVE' }) });
    check('the raw status switch is refused for providers', rawStatus.status === 400, `HTTP ${rawStatus.status} ${rawStatus.body?.message ?? ''}`);

    // ── B. Unpublish ───────────────────────────────────────────────────────
    console.log('\n=== B. Unpublish ===');
    check('the doctor is listed for patients before', await listed());
    const noReason = await act({ action: 'UNPUBLISH' });
    check('unpublishing needs a reason', noReason.status === 400, `HTTP ${noReason.status}`);

    // An open booking, to see it counted.
    const early = await book();
    const earlyId = early.body?.data?.booking?.id ?? early.body?.data?.id;
    check('a booking made while published goes through', early.status === 201, `HTTP ${early.status} ${early.body?.message ?? ''}`);

    const unpub = await act({ action: 'UNPUBLISH', reason: 'Profile photo under review' });
    check('admin unpublishes, and sees the open bookings they still hold', unpub.status === 200 && unpub.body?.data?.openBookings === 1, JSON.stringify(unpub.body?.data ?? unpub.body));
    check('hidden from patients, even with includeOffline', !(await listed()));
    const blocked = await book();
    check('patients cannot book them', blocked.status === 403 && /not taking new bookings/i.test(blocked.body?.message ?? ''), `HTTP ${blocked.status} ${blocked.body?.message}`);

    const stillSignsIn = await doctorLogin();
    check('an unpublished doctor can still sign in', stillSignsIn.status === 200, `HTTP ${stillSignsIn.status}`);
    const wallet = await call('/wallet/summary', doctorToken);
    check('…and use the app for their existing work', wallet.status === 200, `HTTP ${wallet.status}`);
    const online = await call('/partner/doctor/profile/toggle-status', doctorToken, { method: 'PATCH', body: JSON.stringify({ isOnline: true, latitude: 21.17, longitude: 72.83 }) });
    check('…but cannot go online', online.status === 400 && /not taking new bookings/i.test(online.body?.message ?? ''), `HTTP ${online.status} ${online.body?.message}`);
    const profile = await prisma.staffProfile.findUnique({ where: { id: doctorStaffId } });
    check('they were taken offline', profile?.isOnline === false && profile?.isPublished === false && profile?.unpublishedReason === 'Profile photo under review');

    const pub = await act({ action: 'PUBLISH' });
    check('admin publishes again', pub.status === 200 && (await listed()), `HTTP ${pub.status}`);

    // ── C. Suspend ─────────────────────────────────────────────────────────
    console.log('\n=== C. Suspend ===');
    const past = await act({ action: 'SUSPEND', reason: 'Late twice', suspendedUntil: new Date(Date.now() - 60_000).toISOString() });
    check('a suspension ending in the past is refused', past.status === 400, `HTTP ${past.status}`);

    const until = new Date(Date.now() + 6_000);
    const susp = await act({ action: 'SUSPEND', reason: 'Missed three visits this week', suspendedUntil: until.toISOString() });
    check('admin suspends with a reason and an end time', susp.status === 200, `HTTP ${susp.status} ${susp.body?.message ?? ''}`);

    const refused = await doctorLogin();
    check('a suspended doctor cannot sign in, and is told why', refused.status === 400 && /suspended/i.test(refused.body?.message ?? '') && /Missed three visits/.test(refused.body?.message ?? ''), `HTTP ${refused.status} ${refused.body?.message}`);
    const oldSession = await call('/wallet/summary', doctorToken);
    check('their existing session stops working', oldSession.status === 403 && /suspended/i.test(oldSession.body?.message ?? ''), `HTTP ${oldSession.status} ${oldSession.body?.message}`);
    check('hidden from patients while suspended', !(await listed()));

    await sleep(Math.max(0, until.getTime() - Date.now()) + 1500);
    const back = await doctorLogin();
    check('once the end time passes, signing in works again', back.status === 200, `HTTP ${back.status} ${back.body?.message ?? ''}`);
    const lifted = await prisma.user.findUnique({ where: { id: doctorUserId } });
    check('the account is active again', lifted?.status === 'ACTIVE', `${lifted?.status}`);

    const open = await act({ action: 'SUSPEND', reason: 'Investigating a complaint' });
    const lift = await act({ action: 'LIFT_SUSPENSION' });
    check('a suspension without an end is lifted by an admin', open.status === 200 && lift.status === 200 && (await doctorLogin()).status === 200, `HTTP ${open.status}/${lift.status}`);

    // ── D. Deactivate / Activate ───────────────────────────────────────────
    console.log('\n=== D. Deactivate ===');
    const deact = await act({ action: 'DEACTIVATE', reason: 'Left the platform' });
    const deactLogin = await doctorLogin();
    check('a deactivated doctor cannot sign in', deact.status === 200 && deactLogin.status === 400 && /inactive/i.test(deactLogin.body?.message ?? ''), `HTTP ${deact.status}/${deactLogin.status} ${deactLogin.body?.message}`);
    const suspendInactive = await act({ action: 'SUSPEND', reason: 'Should not apply' });
    check('a deactivated doctor cannot also be suspended', suspendInactive.status === 400, `HTTP ${suspendInactive.status}`);
    const react = await act({ action: 'ACTIVATE' });
    check('admin activates the account again', react.status === 200 && (await doctorLogin()).status === 200, `HTTP ${react.status}`);

    // ── E. Record and notices ──────────────────────────────────────────────
    console.log('\n=== E. History and notices ===');
    const overview = await call(`/admin/providers/${doctorUserId}`, adminToken);
    const history: any[] = overview.body?.data?.availability?.history ?? [];
    const actions = history.map((h) => h.action).reverse();
    check(
      'every change is in the history, in order',
      JSON.stringify(actions) ===
        JSON.stringify(['UNPUBLISHED', 'PUBLISHED', 'SUSPENDED', 'SUSPENSION_LIFTED', 'SUSPENDED', 'SUSPENSION_LIFTED', 'DEACTIVATED', 'ACTIVATED']),
      JSON.stringify(actions),
    );
    const auto = history.find((h) => h.action === 'SUSPENSION_LIFTED' && h.by === 'System');
    check('the scheduled lift is recorded as done by the system', !!auto);
    check('the overview reports the provider back in service', overview.body?.data?.availability?.takingNewWork === true);

    const notices = await prisma.notification.findMany({ where: { userId: doctorUserId }, orderBy: { createdAt: 'asc' } });
    check(
      'the provider was told each time, with the reason',
      notices.some((n) => n.title.includes('hidden') && n.body.includes('Profile photo under review')) &&
        notices.some((n) => n.title.includes('suspended') && n.body.includes('Missed three visits')) &&
        notices.some((n) => n.title.includes('deactivated') && n.body.includes('Left the platform')),
      notices.map((n) => n.title).join(' | '),
    );

    if (earlyId) {
      await prisma.doctorBooking.deleteMany({ where: { id: earlyId } });
    }
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const profile = await retryDb(() => prisma.patientProfile.findUnique({ where: { userId: patient.id } }));
      const bookings = profile ? await retryDb(() => prisma.serviceBooking.findMany({ where: { patientId: profile.id }, select: { id: true } })) : [];
      const ids = bookings.map((b) => b.id);
      await retryDb(() => prisma.bookingEvent.deleteMany({ where: { bookingId: { in: ids } } }));
      await retryDb(() => prisma.doctorBooking.deleteMany({ where: { id: { in: ids } } }));
      await retryDb(() => prisma.adminNotification.deleteMany({ where: { entityId: { in: [...ids, doctorUserId, doctorStaffId].filter(Boolean) } } }));
      await retryDb(() => prisma.crmLead.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.checkoutIntent.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.serviceBooking.deleteMany({ where: { id: { in: ids } } }));
      const userIds = [patient.id, doctorUserId].filter(Boolean);
      await retryDb(() => prisma.notification.deleteMany({ where: { userId: { in: userIds } } }));
      // The test's own fixtures go straight to the database: the API rightly
      // refuses to delete a provider.
      await retryDb(() => prisma.user.deleteMany({ where: { id: { in: userIds } } }));
      if (areaId) await call(`/admin/locations/${areaId}`, adminToken, { method: 'DELETE' });
      console.log(`  removed ${ids.length} booking(s), ${userIds.length} users and the area`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
