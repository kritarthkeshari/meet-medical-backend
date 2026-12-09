/**
 * End-to-end check that physiotherapy packages are sold by the session, through the API.
 *
 *  - an admin creates a physiotherapy service whose package is 10 sessions of
 *    45 minutes, usable for 20 days, and the app is told all three;
 *  - a package with sessions but no session length, or no validity, is refused;
 *  - booking that package generates 10 visits to work through — not 20, the
 *    days it is valid for — whichever way it is booked;
 *  - picking more sessions than the package holds, or one past its validity,
 *    is refused;
 *  - the long-stay discount is measured against the validity window, not
 *    against the number of sessions;
 *  - a day-based nursing package still books a visit per day;
 *  - the provider is shown the package as sessions.
 *
 * Everything it creates is deleted again, even when a check fails.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, Role } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();
const PASSWORD = 'Sessions#2026';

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
async function waitUntil<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 10000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() - start > timeoutMs) return v;
    await sleep(300);
  }
}
const rand = () => Math.floor(Math.random() * 1e8).toString().padStart(8, '0');
const msg = (r: { body: any }) => String(r.body?.message ?? r.body?.error ?? '').slice(0, 140);
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

(async () => {
  await retryDb(() => prisma.$queryRaw`SELECT 1`);
  const stamp = rand();
  const hash = await bcrypt.hash(PASSWORD, 10);
  const adminToken = await login('admin@docnity.com', 'admin123');

  const areaRes = await call('/admin/locations', adminToken, {
    method: 'POST',
    body: JSON.stringify({ name: `E2E Sessions Area ${stamp}`, city: 'E2E Pune', centerLat: 18.5204, centerLng: 73.8567, radiusKm: 25, isActive: true }),
  });
  const area = areaRes.body?.data?.location as { id: string };
  if (!area?.id) throw new Error(`Could not create the test area: ${JSON.stringify(areaRes.body).slice(0, 200)}`);

  const patient = await prisma.user.create({
    data: { name: 'E2E Sessions Patient', phone: `73${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
    include: { patientProfile: true },
  });
  const therapist = await prisma.user.create({
    data: {
      name: 'E2E Sessions Physio',
      phone: `75${stamp}`,
      passwordHash: hash,
      role: Role.STAFF,
      staffProfile: { create: { staffType: 'PHYSIOTHERAPIST', verificationStatus: 'APPROVED', isOnline: true } },
    },
    include: { staffProfile: true },
  });

  const serviceIds: string[] = [];

  const makeService = async (name: string, type: string, carePlans: unknown[], durationDiscounts: unknown[] = []) => {
    const res = await call('/admin/nursing-services', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        name: `${name} ${stamp}`,
        type,
        description: 'E2E fixture',
        basePrice: 900,
        isActive: true,
        workingDays: [],
        timeSlots: [],
        slotMinutes: 45,
        minNoticeMinutes: 0,
        serviceLocations: [{ locationId: area.id, basePrice: 900 }],
        carePlans,
        durationDiscounts,
      }),
    });
    const service = res.body?.data?.service;
    if (service?.id) serviceIds.push(service.id);
    return { id: service?.id as string, res };
  };

  try {
    const patientToken = await login(patient.phone);

    // ── A. A package sold by the session ───────────────────────────────────
    console.log('\n=== A. A physiotherapy package is sessions, not days ===');
    const physio = await makeService(
      'E2E Physiotherapy at Home',
      'PHYSIOTHERAPY',
      [
        { name: 'Recovery Plan', sessionCount: 10, sessionMinutes: 45, validityDays: 20, price: 9000, strikePrice: 10000, isActive: true },
        { name: 'Starter Plan', sessionCount: 5, sessionMinutes: 30, validityDays: 10, price: 4750, isActive: true },
      ],
      // Long enough to catch the validity window, far beyond the session count.
      [{ minDays: 15, amount: 300, label: 'Course saving' }],
    );
    check('the service is created with its session plans', physio.res.status === 201 && !!physio.id, `HTTP ${physio.res.status} ${msg(physio.res)}`);

    const page = await call(`/nursing/services/${physio.id}`, null);
    const plans = page.body?.data?.service?.carePlans ?? [];
    const recovery = plans.find((p: any) => p.name === 'Recovery Plan');
    check(
      'the app is told sessions, session length and validity',
      page.status === 200 && recovery?.sessionCount === 10 && recovery?.sessionMinutes === 45 && recovery?.validityDays === 20,
      JSON.stringify({ sessions: recovery?.sessionCount, minutes: recovery?.sessionMinutes, validity: recovery?.validityDays }),
    );
    check('the day count is kept in step with the validity', recovery?.durationDays === 20, `${recovery?.durationDays}`);

    const noLength = await call('/admin/nursing-services', adminToken, {
      method: 'POST',
      body: JSON.stringify({ name: `E2E Bad Plan A ${stamp}`, type: 'PHYSIOTHERAPY', basePrice: 900, carePlans: [{ name: 'Nameless', sessionCount: 5, validityDays: 10, price: 100 }] }),
    });
    check('a session package with no session length is refused', noLength.status === 400 && /length of one session/i.test(msg(noLength)), `HTTP ${noLength.status} ${msg(noLength)}`);

    const noValidity = await call('/admin/nursing-services', adminToken, {
      method: 'POST',
      body: JSON.stringify({ name: `E2E Bad Plan B ${stamp}`, type: 'PHYSIOTHERAPY', basePrice: 900, carePlans: [{ name: 'Nameless', sessionCount: 5, sessionMinutes: 45, price: 100, durationDays: 0 }] }),
    });
    check('a session package with no validity is refused', noValidity.status === 400 && /validity/i.test(msg(noValidity)), `HTTP ${noValidity.status} ${msg(noValidity)}`);

    const planId = recovery?.id as string;

    // ── B. Booking it is ten visits, not twenty ────────────────────────────
    console.log('\n=== B. The booking is as many visits as it has sessions ===');
    const viaNursing = await call('/nursing/requests', patientToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceId: physio.id,
        carePlanId: planId,
        scheduledAt: inDays(2),
        visitsPerDay: 1,
        patientDetails: { name: 'E2E Patient', phone: '9876543210', age: 40, gender: 'MALE', mainConcern: 'Knee' },
        paymentMethod: 'COD',
        location: { lat: 18.5204, lng: 73.8567, address: '9 Sessions Road, Pune' },
      }),
    });
    const requestId = viaNursing.body?.data?.request?.id ?? viaNursing.body?.data?.id;
    check('the patient books the 10-session package', viaNursing.status === 201 && !!requestId, `HTTP ${viaNursing.status} ${msg(viaNursing)}`);

    const sessionRows = requestId
      ? await waitUntil(() => prisma.attendanceSession.count({ where: { nursingRequestId: requestId } }), (n) => n > 0)
      : 0;
    check('it generates 10 visits to work through — not the 20 days it is valid for', sessionRows === 10, `${sessionRows} sessions`);

    // The same package booked through the generic bookings API, as the
    // physiotherapy screen in the app does.
    const viaBookings = await call('/bookings', patientToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceType: 'PHYSIOTHERAPY',
        scheduledAt: inDays(3),
        startLocationLat: 18.5204,
        startLocationLng: 73.8567,
        amount: 9000,
        paymentMethod: 'COD',
        notes: JSON.stringify({
          __docnity__: 1,
          carePlanId: planId,
          carePlanName: 'Recovery Plan',
          sessionCount: 10,
          sessionMinutes: 45,
          validityDays: 20,
          durationDays: 20,
          patientName: 'E2E Patient',
          address: '9 Sessions Road, Pune',
          serviceName: 'Physiotherapy at Home',
        }),
      }),
    });
    const bookingId = viaBookings.body?.data?.booking?.id ?? viaBookings.body?.data?.id;
    const bookingSessions = bookingId
      ? await waitUntil(() => prisma.attendanceSession.count({ where: { bookingId } }), (n) => n > 0)
      : 0;
    check(
      'booked from the physiotherapy screen it is also 10 visits, not 20',
      viaBookings.status === 201 && bookingSessions === 10,
      `HTTP ${viaBookings.status} ${bookingSessions} sessions`,
    );

    // ── C. What the package will not allow ─────────────────────────────────
    console.log('\n=== C. Sessions and validity are enforced ===');
    const tooMany = await call('/nursing/requests', patientToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceId: physio.id,
        carePlanId: planId,
        scheduledAt: inDays(2),
        visitDates: Array.from({ length: 12 }, (_, i) => inDays(2 + i)),
        patientDetails: { name: 'E2E Patient', phone: '9876543210', age: 40, gender: 'MALE', mainConcern: 'Knee' },
        paymentMethod: 'COD',
        location: { lat: 18.5204, lng: 73.8567, address: '9 Sessions Road, Pune' },
      }),
    });
    check('picking 12 sessions from a 10-session package is refused', tooMany.status === 400 && /includes 10 sessions/i.test(msg(tooMany)), `HTTP ${tooMany.status} ${msg(tooMany)}`);

    const tooLate = await call('/nursing/requests', patientToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceId: physio.id,
        carePlanId: planId,
        scheduledAt: inDays(2),
        visitDates: [inDays(3), inDays(40)],
        patientDetails: { name: 'E2E Patient', phone: '9876543210', age: 40, gender: 'MALE', mainConcern: 'Knee' },
        paymentMethod: 'COD',
        location: { lat: 18.5204, lng: 73.8567, address: '9 Sessions Road, Pune' },
      }),
    });
    check('a session past the validity window is refused', tooLate.status === 400 && /valid for 20 days/i.test(msg(tooLate)), `HTTP ${tooLate.status} ${msg(tooLate)}`);

    const within = await call('/nursing/requests', patientToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceId: physio.id,
        carePlanId: planId,
        scheduledAt: inDays(2),
        visitsPerDay: 1,
        visitDates: [inDays(3), inDays(5), inDays(9)],
        patientDetails: { name: 'E2E Patient', phone: '9876543210', age: 40, gender: 'MALE', mainConcern: 'Knee' },
        paymentMethod: 'COD',
        location: { lat: 18.5204, lng: 73.8567, address: '9 Sessions Road, Pune' },
      }),
    });
    const partialId = within.body?.data?.request?.id ?? within.body?.data?.id;
    const partialRows = partialId ? await prisma.attendanceSession.count({ where: { nursingRequestId: partialId } }) : 0;
    check('using three of the ten sessions books three visits', within.status === 201 && partialRows === 3, `HTTP ${within.status} ${partialRows} sessions`);

    // ── D. The long-stay discount reads the validity, not the sessions ─────
    console.log('\n=== D. Long-stay discount on a session package ===');
    const priced = requestId ? await prisma.nursingRequest.findUnique({ where: { id: requestId } }) : null;
    check(
      'the 20-day validity clears the 15-day rule, so ₹300 comes off the ₹9000 package',
      Number(priced?.estimatedPrice) === 8700,
      `₹${priced?.estimatedPrice}`,
    );

    const starter = plans.find((p: any) => p.name === 'Starter Plan');
    const shortBooking = await call('/nursing/requests', patientToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceId: physio.id,
        carePlanId: starter?.id,
        scheduledAt: inDays(2),
        visitsPerDay: 1,
        patientDetails: { name: 'E2E Patient', phone: '9876543210', age: 40, gender: 'MALE', mainConcern: 'Knee' },
        paymentMethod: 'COD',
        location: { lat: 18.5204, lng: 73.8567, address: '9 Sessions Road, Pune' },
      }),
    });
    const shortId = shortBooking.body?.data?.request?.id ?? shortBooking.body?.data?.id;
    const shortRow = shortId ? await prisma.nursingRequest.findUnique({ where: { id: shortId } }) : null;
    check(
      'a 10-day package does not reach the 15-day rule, however many sessions it has',
      Number(shortRow?.estimatedPrice) === 4750,
      `₹${shortRow?.estimatedPrice}`,
    );
    const shortRows = shortId ? await prisma.attendanceSession.count({ where: { nursingRequestId: shortId } }) : 0;
    check('and it books its 5 sessions', shortRows === 5, `${shortRows} sessions`);

    // ── E. Day-based packages are untouched ────────────────────────────────
    console.log('\n=== E. Nursing packages still run by the day ===');
    const nursing = await makeService('E2E Long-Term Nursing', 'LONG_TERM', [
      { name: '7 Day Plan', durationDays: 7, price: 7000, isActive: true },
    ]);
    const nursingPage = await call(`/nursing/services/${nursing.id}`, null);
    const dayPlan = (nursingPage.body?.data?.service?.carePlans ?? [])[0];
    check('a day-based package carries no session fields', dayPlan?.durationDays === 7 && dayPlan?.sessionCount === null, JSON.stringify({ days: dayPlan?.durationDays, sessions: dayPlan?.sessionCount }));

    const dayBooking = await call('/nursing/requests', patientToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceId: nursing.id,
        carePlanId: dayPlan?.id,
        scheduledAt: inDays(2),
        visitsPerDay: 1,
        patientDetails: { name: 'E2E Patient', phone: '9876543210', age: 40, gender: 'MALE', mainConcern: 'Knee' },
        paymentMethod: 'COD',
        location: { lat: 18.5204, lng: 73.8567, address: '9 Sessions Road, Pune' },
      }),
    });
    const dayId = dayBooking.body?.data?.request?.id ?? dayBooking.body?.data?.id;
    const dayRows = dayId ? await prisma.attendanceSession.count({ where: { nursingRequestId: dayId } }) : 0;
    check('a 7-day nursing package still books a visit a day', dayBooking.status === 201 && dayRows === 7, `HTTP ${dayBooking.status} ${dayRows} visits`);

    // ── F. What the provider is shown ──────────────────────────────────────
    console.log('\n=== F. The provider sees sessions ===');
    // A physiotherapist works from the bookings side, which is where their app
    // files a package booking.
    if (bookingId) {
      await prisma.serviceBooking.update({ where: { id: bookingId }, data: { staffId: therapist.staffProfile!.id, status: 'ACCEPTED' } });
    }
    const therapistToken = await login(therapist.phone);
    const assigned = await call(`/partner/physio/requests/${bookingId}`, therapistToken);
    const seen = assigned.body?.data?.request;
    check(
      'the provider is told it is 10 sessions of 45 minutes, valid 20 days',
      assigned.status === 200 && seen?.sessionCount === 10 && seen?.sessionMinutes === 45 && seen?.validityDays === 20 && seen?.totalVisits === 10,
      `HTTP ${assigned.status} ${JSON.stringify({ plan: seen?.carePlan, sessions: seen?.sessionCount, minutes: seen?.sessionMinutes, validity: seen?.validityDays, visits: seen?.totalVisits })}`,
    );
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const requests = await retryDb(() => prisma.nursingRequest.findMany({ where: { patientId: patient.patientProfile!.id }, select: { id: true } }));
      const bookings = await retryDb(() => prisma.serviceBooking.findMany({ where: { patientId: patient.patientProfile!.id }, select: { id: true } }));
      const ids = requests.map((r) => r.id);
      const bookingIds = bookings.map((b) => b.id);
      await retryDb(() => prisma.attendanceSession.deleteMany({ where: { OR: [{ nursingRequestId: { in: ids } }, { bookingId: { in: bookingIds } }] } }));
      await retryDb(() => prisma.nursingRequestTimeline.deleteMany({ where: { nursingRequestId: { in: ids } } }));
      await retryDb(() => prisma.walletTransaction.deleteMany({ where: { OR: [{ nursingRequestId: { in: ids } }, { bookingId: { in: bookingIds } }] } })).catch(() => undefined);
      await retryDb(() => prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } })).catch(() => undefined);
      await retryDb(() => prisma.nursingRequest.deleteMany({ where: { id: { in: ids } } }));
      await retryDb(() => prisma.serviceBooking.deleteMany({ where: { id: { in: bookingIds } } }));
      await retryDb(() => prisma.adminNotification.deleteMany({ where: { entityId: { in: [...ids, ...bookingIds, ...serviceIds] } } }));
      await retryDb(() => prisma.notification.deleteMany({ where: { userId: { in: [patient.id, therapist.id] } } }));
      await retryDb(() => prisma.checkoutIntent.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.crmLead.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.nursingService.deleteMany({ where: { id: { in: serviceIds } } }));
      await retryDb(() => prisma.staffProfile.deleteMany({ where: { userId: therapist.id } }));
      await retryDb(() => prisma.user.deleteMany({ where: { id: { in: [patient.id, therapist.id] } } }));
      await call(`/admin/locations/${area.id}`, adminToken, { method: 'DELETE' });
      console.log(`  removed ${serviceIds.length} services, ${ids.length} request(s), ${bookingIds.length} booking(s), 2 users and the test area`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
