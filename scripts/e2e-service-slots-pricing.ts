/**
 * End-to-end check of area pricing, working days and time slots, through the API.
 *
 *  - an admin creates a service with working days, bookable windows and two
 *    serviced areas at different prices (POST /admin/nursing-services);
 *  - a customer reads the catalogue and the service page from two places and
 *    sees each area's own price (GET /nursing/services, /nursing/services/:id);
 *  - the slot list refuses to offer times that have already passed
 *    (GET /nursing/services/:id/slots);
 *  - a booking is priced from the address, not from anything the app sent, and
 *    a bad time is refused (POST /nursing/requests);
 *  - rating a completed job updates the service's own rating, with no provider
 *    involved (POST /reviews, GET /reviews/service/:id).
 *
 * Everything it creates is deleted again, even when a check fails.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, Role } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();
const PASSWORD = 'SlotsE2e#2026';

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

/** IST wall-clock helpers: the schedule is in the timezone the business runs in. */
const IST = 330 * 60_000;
const istParts = (at: Date) => {
  const d = new Date(at.getTime() + IST);
  return { weekday: d.getUTCDay(), key: d.toISOString().slice(0, 10) };
};
/** The instant of "HH:MM IST" on a local date. */
const istAt = (dateKey: string, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  const [y, mo, d] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, m) - IST);
};
const addDays = (dateKey: string, days: number) => istParts(new Date(istAt(dateKey, '12:00').getTime() + days * 86_400_000)).key;

(async () => {
  await retryDb(() => prisma.$queryRaw`SELECT 1`);

  const stamp = rand();
  const hash = await bcrypt.hash(PASSWORD, 10);
  const adminToken = await login('admin@docnity.com', 'admin123');

  // Two areas far enough apart that neither radius reaches the other. Made and
  // removed through the admin API, so the cached area list stays in step.
  const makeArea = async (body: object) => {
    const r = await call('/admin/locations', adminToken, { method: 'POST', body: JSON.stringify(body) });
    const location = r.body?.data?.location as { id: string } | undefined;
    if (!location?.id) throw new Error(`Could not create a test area: ${JSON.stringify(r.body).slice(0, 200)}`);
    return location;
  };
  const areaA = await makeArea({ name: `E2E Area A ${stamp}`, city: 'E2E Pune', centerLat: 18.5204, centerLng: 73.8567, radiusKm: 12, isActive: true });
  const areaB = await makeArea({ name: `E2E Area B ${stamp}`, city: 'E2E Nagpur', centerLat: 21.1458, centerLng: 79.0882, radiusKm: 12, isActive: true });
  const patient = await prisma.user.create({
    data: { name: 'E2E Slots Patient', phone: `76${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
    include: { patientProfile: true },
  });

  let serviceId = '';

  try {
    const patientToken = await login(`76${stamp}`);

    // Today's weekday is deliberately excluded, so "not carried out today" is
    // exercised without depending on which day the test happens to run.
    const today = istParts(new Date());
    const closedDay = today.weekday;
    const workingDays = [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== closedDay);

    // ── A. Admin creates the service ───────────────────────────────────────
    console.log('\n=== A. Creating a service with days, slots and area prices ===');
    const created = await call('/admin/nursing-services', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        name: `E2E Injection at Home ${stamp}`,
        type: 'QUICK',
        description: 'E2E fixture',
        basePrice: 499,
        strikeBasePrice: 699,
        isActive: true,
        workingDays,
        timeSlots: [
          { start: '09:00', end: '13:00' },
          { start: '14:00', end: '18:00' },
          { start: 'nonsense', end: '10:00' },
        ],
        slotMinutes: 60,
        minNoticeMinutes: 120,
        freeCancelHours: 6,
        rescheduleAllowed: true,
        refundPolicy: 'Full refund as per policy',
        carePlans: [
          {
            name: '7 Day Plan',
            durationDays: 7,
            price: 3500,
            isActive: true,
            locationPrices: [{ locationId: areaB.id, price: 4200, strikePrice: 4800 }],
          },
        ],
        serviceLocations: [
          { locationId: areaA.id, radiusKm: 12 },
          { locationId: areaB.id, radiusKm: 12, basePrice: 599, strikeBasePrice: 799 },
        ],
      }),
    });
    serviceId = created.body?.data?.service?.id ?? '';
    check('admin creates the service', created.status === 201 && !!serviceId, `HTTP ${created.status} ${JSON.stringify(created.body).slice(0, 160)}`);
    if (!serviceId) throw new Error('no service created');

    const saved = await prisma.nursingService.findUnique({ where: { id: serviceId } });
    check('working days, slot length and notice saved', JSON.stringify(saved?.workingDays) === JSON.stringify([...workingDays].sort((a, b) => a - b)) && saved?.slotMinutes === 60 && saved?.minNoticeMinutes === 120, `${JSON.stringify(saved?.workingDays)} ${saved?.slotMinutes}m ${saved?.minNoticeMinutes}m`);
    // Compared field by field: JSONB stores object keys in its own order.
    const windows = (saved?.timeSlots ?? []) as { start: string; end: string }[];
    check(
      'a malformed time window is dropped, the good ones kept',
      windows.length === 2 && windows[0].start === '09:00' && windows[0].end === '13:00' && windows[1].start === '14:00' && windows[1].end === '18:00',
      JSON.stringify(saved?.timeSlots),
    );
    check('booking rules saved', saved?.freeCancelHours === 6 && saved?.rescheduleAllowed === true && saved?.refundPolicy === 'Full refund as per policy', `${saved?.freeCancelHours}h ${saved?.rescheduleAllowed} ${saved?.refundPolicy}`);

    const links = await prisma.serviceLocation.findMany({ where: { nursingServiceId: serviceId } });
    const linkB = links.find((l) => l.locationId === areaB.id);
    const linkA = links.find((l) => l.locationId === areaA.id);
    check('area B carries its own price, area A does not', Number(linkB?.basePrice) === 599 && linkA?.basePrice === null, `B ${linkB?.basePrice} A ${linkA?.basePrice}`);
    const planPrices = await prisma.carePlanLocationPrice.findMany({ where: { carePlan: { nursingServiceId: serviceId } } });
    check('the package price for area B is saved', planPrices.length === 1 && Number(planPrices[0].price) === 4200 && planPrices[0].locationId === areaB.id, `${planPrices.length} row(s)`);

    // ── B. The customer sees the price where they are ──────────────────────
    console.log('\n=== B. The price follows the place ===');
    const inA = { lat: 18.5204, lng: 73.8567 };
    const inB = { lat: 21.1458, lng: 79.0882 };

    const listA = await call(`/nursing/services?lat=${inA.lat}&lng=${inA.lng}`, null);
    const listB = await call(`/nursing/services?lat=${inB.lat}&lng=${inB.lng}`, null);
    const fromA = listA.body?.data?.services?.find((s: any) => s.id === serviceId);
    const fromB = listB.body?.data?.services?.find((s: any) => s.id === serviceId);
    check('catalogue price in area A is the service price', fromA?.basePrice === 499, `${fromA?.basePrice}`);
    check("catalogue price in area B is area B's price", fromB?.basePrice === 599, `${fromB?.basePrice}`);
    check("area B's own strike price is shown, not the service's", fromB?.strikeBasePrice === 799 && fromA?.strikeBasePrice === 699, `A ${fromA?.strikeBasePrice} B ${fromB?.strikeBasePrice}`);

    const detailA = await call(`/nursing/services/${serviceId}?lat=${inA.lat}&lng=${inA.lng}`, null);
    const detailB = await call(`/nursing/services/${serviceId}?lat=${inB.lat}&lng=${inB.lng}`, null);
    const detailSwitched = await call(`/nursing/services/${serviceId}?locationId=${areaB.id}`, null);
    check('service page prices for area A', detailA.body?.data?.service?.basePrice === 499 && detailA.body?.data?.service?.serviceArea?.id === areaA.id, `${detailA.body?.data?.service?.basePrice} in ${detailA.body?.data?.service?.serviceArea?.name}`);
    check('service page prices for area B', detailB.body?.data?.service?.basePrice === 599 && detailB.body?.data?.service?.serviceArea?.id === areaB.id, `${detailB.body?.data?.service?.basePrice}`);
    check('switching city by hand prices for that city', detailSwitched.body?.data?.service?.basePrice === 599, `${detailSwitched.body?.data?.service?.basePrice}`);
    check("the package is priced for the area too", detailB.body?.data?.service?.carePlans?.[0]?.price === 4200 && detailA.body?.data?.service?.carePlans?.[0]?.price === 3500, `A ${detailA.body?.data?.service?.carePlans?.[0]?.price} B ${detailB.body?.data?.service?.carePlans?.[0]?.price}`);

    const noPlace = await call(`/nursing/services/${serviceId}`, null);
    check('with no place given, the service price stands', noPlace.body?.data?.service?.basePrice === 499 && noPlace.body?.data?.service?.serviceArea === null);

    // ── C. Slots ───────────────────────────────────────────────────────────
    console.log('\n=== C. Times that can still be booked ===');
    const slotsRes = await call(`/nursing/services/${serviceId}/slots`, null);
    const slotData = slotsRes.body?.data;
    check('slots endpoint answers with the schedule', slotsRes.status === 200 && slotData?.slotMinutes === 60 && Array.isArray(slotData?.days), `HTTP ${slotsRes.status}`);
    check('the closed weekday is never offered', (slotData?.days ?? []).every((d: any) => d.weekday !== closedDay), JSON.stringify((slotData?.days ?? []).map((d: any) => d.weekday)));

    const todayList = await call(`/nursing/services/${serviceId}/slots?date=${today.key}`, null);
    const todaySlots: any[] = todayList.body?.data?.slots ?? [];
    check('today is closed, so it offers nothing', todaySlots.length === 0, `${todaySlots.length} slots`);

    const openDay = slotData?.days?.[0]?.date;
    const openList = await call(`/nursing/services/${serviceId}/slots?date=${openDay}`, null);
    const openSlots: any[] = openList.body?.data?.slots ?? [];
    check('an open day offers its windows only', openSlots.length > 0 && openSlots.every((s: any) => (s.start >= '09:00' && s.start < '13:00') || (s.start >= '14:00' && s.start < '18:00')), openSlots.map((s: any) => s.start).join(','));
    const bookableSlots = openSlots.filter((s: any) => s.available);
    check('every slot offered is in the future', bookableSlots.length > 0 && bookableSlots.every((s: any) => new Date(s.startsAt).getTime() > Date.now()), `${bookableSlots.length} bookable`);

    // ── D. Booking ─────────────────────────────────────────────────────────
    console.log('\n=== D. Booking is priced and timed by the server ===');
    const bookable = openSlots.find((s: any) => s.available);
    const patientDetails = { name: 'E2E Patient', phone: '9876543210', age: 40, gender: 'MALE', mainConcern: 'Injection' };
    const bookingBody = (overrides: Record<string, unknown>) =>
      JSON.stringify({
        serviceId,
        scheduledAt: bookable.startsAt,
        patientDetails,
        paymentMethod: 'COD',
        location: { lat: inB.lat, lng: inB.lng, address: '221B Area B Road, Nagpur' },
        ...overrides,
      });

    const past = await call('/nursing/requests', patientToken, {
      method: 'POST',
      body: bookingBody({ scheduledAt: new Date(Date.now() - 3 * 3_600_000).toISOString() }),
    });
    check('a time already past is refused', past.status === 400 && /passed/i.test(past.body?.message ?? ''), `HTTP ${past.status} ${past.body?.message}`);

    const closedDate = addDays(today.key, 7); // same weekday as today, which is closed
    const onClosedDay = await call('/nursing/requests', patientToken, {
      method: 'POST',
      body: bookingBody({ scheduledAt: istAt(closedDate, '10:00').toISOString() }),
    });
    check('a day the service does not work is refused', onClosedDay.status === 400 && /not carried out/i.test(onClosedDay.body?.message ?? ''), `HTTP ${onClosedDay.status} ${onClosedDay.body?.message}`);

    const outOfHours = await call('/nursing/requests', patientToken, {
      method: 'POST',
      body: bookingBody({ scheduledAt: istAt(openDay, '22:00').toISOString() }),
    });
    check('a time outside the service hours is refused', outOfHours.status === 400 && /between/i.test(outOfHours.body?.message ?? ''), `HTTP ${outOfHours.status} ${outOfHours.body?.message}`);

    const tooSoonDay = istParts(new Date(Date.now() + 30 * 60_000));
    if (tooSoonDay.weekday !== closedDay) {
      const soon = await call('/nursing/requests', patientToken, {
        method: 'POST',
        body: bookingBody({ scheduledAt: new Date(Date.now() + 30 * 60_000).toISOString() }),
      });
      check('inside the notice period is refused', soon.status === 400, `HTTP ${soon.status} ${soon.body?.message}`);
    }

    const booked = await call('/nursing/requests', patientToken, { method: 'POST', body: bookingBody({}) });
    const requestId = booked.body?.data?.request?.id ?? booked.body?.data?.id;
    check('a valid slot books', booked.status === 201 && !!requestId, `HTTP ${booked.status} ${JSON.stringify(booked.body).slice(0, 200)}`);

    const row = requestId ? await prisma.nursingRequest.findUnique({ where: { id: requestId } }) : null;
    check("charged area B's price, and the area is recorded", Number(row?.estimatedPrice) === 599 && row?.locationId === areaB.id, `₹${row?.estimatedPrice} in ${row?.locationId === areaB.id ? 'area B' : String(row?.locationId)}`);

    // ── D2. Packages are listed at the area's price ────────────────────────
    console.log('\n=== D2. Package prices follow the patient ===');
    const plansIn = async (place: { lat: number; lng: number } | null) => {
      const query = place ? `&lat=${place.lat}&lng=${place.lng}` : '';
      const res = await call(`/nursing/care-plans?serviceId=${serviceId}${query}`, null);
      return { res, plan: (res.body?.data?.carePlans ?? [])[0] };
    };

    const plansA = await plansIn(inA);
    const plansB = await plansIn(inB);
    const plansNowhere = await plansIn(null);
    check(
      'the same package is listed at each area’s own price',
      Number(plansA.plan?.price) === 3500 && Number(plansB.plan?.price) === 4200,
      `area A ₹${plansA.plan?.price}, area B ₹${plansB.plan?.price}`,
    );
    check(
      'and at the service’s own price with no place given',
      Number(plansNowhere.plan?.price) === 3500,
      `₹${plansNowhere.plan?.price}`,
    );
    check(
      'the listing names the area it priced for',
      plansB.plan?.serviceArea?.id === areaB.id,
      `${plansB.plan?.serviceArea?.name ?? 'none'}`,
    );

    // What the patient was shown is what the booking charges.
    const planBooking = await call('/nursing/requests', patientToken, {
      method: 'POST',
      body: bookingBody({ carePlanId: plansB.plan?.id }),
    });
    const planRequestId = planBooking.body?.data?.request?.id ?? planBooking.body?.data?.id;
    const planRow = planRequestId ? await prisma.nursingRequest.findUnique({ where: { id: planRequestId } }) : null;
    check(
      'booking that package in area B is charged the price area B listed',
      planBooking.status === 201 && Number(planRow?.estimatedPrice) === Number(plansB.plan?.price),
      `listed ₹${plansB.plan?.price}, charged ₹${planRow?.estimatedPrice}`,
    );

    // ── E. Rating the service ──────────────────────────────────────────────
    console.log('\n=== E. Rating counts for the service ===');
    const reviewable0 = await call(`/reviews/reviewable?serviceId=${serviceId}`, patientToken);
    check('a booking not yet completed is not offered for rating', (reviewable0.body?.data?.bookings ?? []).length === 0, JSON.stringify(reviewable0.body?.data?.bookings ?? []).slice(0, 120));

    await prisma.nursingRequest.update({ where: { id: requestId }, data: { status: 'COMPLETED' } });
    const reviewable = await call(`/reviews/reviewable?serviceId=${serviceId}`, patientToken);
    const offered = reviewable.body?.data?.bookings ?? [];
    check('the completed booking is offered for rating', offered.length === 1 && offered[0].bookingId === requestId && offered[0].serviceId === serviceId, JSON.stringify(offered).slice(0, 160));

    const rated = await call('/reviews', patientToken, {
      method: 'POST',
      body: JSON.stringify({ bookingId: requestId, rating: 4, comment: 'Nurse was on time and careful.' }),
    });
    check('rating without a provider id is accepted', rated.status === 201, `HTTP ${rated.status} ${JSON.stringify(rated.body).slice(0, 160)}`);

    const afterRating = await prisma.nursingService.findUnique({ where: { id: serviceId }, select: { rating: true } });
    check("the service's own rating is updated", Number(afterRating?.rating) === 4, `${afterRating?.rating}`);

    const serviceReviews = await call(`/reviews/service/${serviceId}`, null);
    check('the review shows on the service page', serviceReviews.body?.data?.reviewCount === 1 && serviceReviews.body?.data?.averageRating === 4, JSON.stringify(serviceReviews.body?.data).slice(0, 160));

    const savedReview = await prisma.review.findFirst({ where: { nursingRequestId: requestId } });
    check('the review names the service it is about', savedReview?.nursingServiceId === serviceId, `${savedReview?.nursingServiceId}`);

    const reviewableAfter = await call(`/reviews/reviewable?serviceId=${serviceId}`, patientToken);
    check('an already-rated booking is not offered again', (reviewableAfter.body?.data?.bookings ?? []).length === 0);

    const twice = await call('/reviews', patientToken, { method: 'POST', body: JSON.stringify({ bookingId: requestId, rating: 1 }) });
    check('rating the same booking twice is refused', twice.status === 400, `HTTP ${twice.status}`);
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const requests = await retryDb(() => prisma.nursingRequest.findMany({ where: { patientId: patient.patientProfile!.id }, select: { id: true } }));
      const ids = requests.map((r) => r.id);
      await retryDb(() => prisma.review.deleteMany({ where: { OR: [{ nursingRequestId: { in: ids } }, { patientId: patient.patientProfile!.id }] } }));
      await retryDb(() => prisma.nursingRequestTimeline.deleteMany({ where: { nursingRequestId: { in: ids } } }));
      await retryDb(() => prisma.walletTransaction.deleteMany({ where: { nursingRequestId: { in: ids } } })).catch(() => undefined);
      await retryDb(() => prisma.nursingRequest.deleteMany({ where: { id: { in: ids } } }));
      await retryDb(() => prisma.notification.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.checkoutIntent.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.crmLead.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.user.deleteMany({ where: { id: patient.id } }));
      if (serviceId) {
        await retryDb(() => prisma.adminNotification.deleteMany({ where: { entityId: { in: [serviceId, ...ids] } } }));
        await retryDb(() => prisma.nursingService.deleteMany({ where: { id: serviceId } }));
      }
      // After the service is gone nothing links the areas, so these delete
      // outright and refresh the cached list.
      await call(`/admin/locations/${areaA.id}`, adminToken, { method: 'DELETE' });
      await call(`/admin/locations/${areaB.id}`, adminToken, { method: 'DELETE' });
      console.log(`  removed the service, ${ids.length} booking(s), 2 areas and 1 patient`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
