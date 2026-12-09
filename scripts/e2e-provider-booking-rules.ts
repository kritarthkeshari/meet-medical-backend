/**
 * End-to-end check of what a provider may do to a booking, through the API.
 *
 *  - a doctor can turn down a booking they have not accepted yet;
 *  - once accepted, the doctor cannot cancel it, reschedule it, or submit the
 *    visit as "not completed" (which cancels it);
 *  - a nurse who accepted a request cannot cancel or reschedule it;
 *  - before completion the provider sees the patient's address and location;
 *    after completion the booking detail and lists hide both;
 *  - closing a doctor visit with the patient's OTP pays the doctor their fee
 *    (not the fee plus Docnity's commission), once, and only the doctor on the
 *    booking can close it.
 *
 * Everything it creates is deleted again, even when a check fails.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, Role } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();
const PASSWORD = 'BookingRules#2026';
const ADDRESS = '12 Test Lane, E2E Jaipur';
const HIDDEN = 'Address hidden after the visit';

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
const refused = (r: { status: number }) => r.status >= 400 && r.status < 500;
const msg = (r: { body: any }) => String(r.body?.message ?? r.body?.error ?? '').slice(0, 120);

/** Finds the object with this id anywhere in a response body. */
function findById(node: any, id: string): any {
  if (!node || typeof node !== 'object') return null;
  if (node.id === id) return node;
  for (const v of Array.isArray(node) ? node : Object.values(node)) {
    const hit = findById(v, id);
    if (hit) return hit;
  }
  return null;
}

(async () => {
  await retryDb(() => prisma.$queryRaw`SELECT 1`);
  const stamp = rand();
  const hash = await bcrypt.hash(PASSWORD, 10);
  const adminToken = await login('admin@docnity.com', 'admin123');

  const areaRes = await call('/admin/locations', adminToken, {
    method: 'POST',
    body: JSON.stringify({ name: `E2E Rules Area ${stamp}`, city: 'E2E Jaipur', centerLat: 26.9124, centerLng: 75.7873, radiusKm: 20, isActive: true }),
  });
  const area = areaRes.body?.data?.location as { id: string };
  if (!area?.id) throw new Error(`Could not create the test area: ${JSON.stringify(areaRes.body).slice(0, 200)}`);

  const patient = await prisma.user.create({
    data: { name: 'E2E Rules Patient', phone: `71${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
    include: { patientProfile: true },
  });
  const nurse = await prisma.user.create({
    data: {
      name: 'E2E Rules Nurse',
      phone: `72${stamp}`,
      passwordHash: hash,
      role: Role.STAFF,
      staffProfile: { create: { staffType: 'NURSE', verificationStatus: 'APPROVED', isOnline: true } },
    },
    include: { staffProfile: true },
  });

  const doctorUserIds: string[] = [];
  const nursingRequestIds: string[] = [];

  const makeDoctor = async (suffix: string) => {
    const created = await call('/admin/staff', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        name: `E2E Dr Rules ${suffix} ${stamp}`,
        phone: `7${suffix}${stamp}`,
        type: 'DOCTOR',
        password: PASSWORD,
        consultationFee: 1500,
        platformCommission: 500,
        isOnline: true,
        verificationStatus: 'APPROVED',
      }),
    });
    const user = created.body?.data?.user;
    if (!user?.id) throw new Error(`Could not create doctor: ${JSON.stringify(created.body).slice(0, 200)}`);
    doctorUserIds.push(user.id);
    return { userId: user.id as string, staffId: user.staffProfile.id as string, token: await login(`7${suffix}${stamp}`) };
  };

  try {
    const patientToken = await login(patient.phone);
    const doctor = await makeDoctor('3');
    const otherDoctor = await makeDoctor('4');

    const book = async (hoursAhead: number) => {
      const r = await call('/bookings', patientToken, {
        method: 'POST',
        body: JSON.stringify({
          serviceType: 'DOCTOR_VISIT',
          scheduledAt: new Date(Date.now() + hoursAhead * 3_600_000).toISOString(),
          startLocationLat: 26.9124,
          startLocationLng: 75.7873,
          address: ADDRESS,
          staffId: doctor.staffId,
          amount: 2000,
          paymentMethod: 'COD',
          notes: JSON.stringify({ patientName: 'Asha', concern: 'Fever', consultationMode: 'Home Visit', address: ADDRESS }),
        }),
      });
      const id = r.body?.data?.booking?.id ?? r.body?.data?.id;
      if (!id) throw new Error(`Booking failed: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      await waitUntil(() => prisma.doctorBooking.findUnique({ where: { id } }), (v) => !!v);
      return id as string;
    };

    // ── A. Doctor: turning down before accepting is still allowed ───────────
    console.log('\n=== A. Doctor turns down a booking not yet accepted ===');
    const pendingId = await book(30);
    const pendingStatus = (await prisma.doctorBooking.findUnique({ where: { id: pendingId } }))?.status;
    const turnedDown = await call(`/partner/doctor/bookings/${pendingId}/reject`, doctor.token, { method: 'PATCH', body: '{}' });
    check('a doctor can reject a booking they have not accepted', turnedDown.status === 200, `was ${pendingStatus}; HTTP ${turnedDown.status} ${msg(turnedDown)}`);

    // ── B. Doctor: after accepting, no cancel or reschedule ─────────────────
    console.log('\n=== B. Doctor cannot cancel or reschedule after accepting ===');
    const bookingId = await book(28);
    const approved = await call(`/partner/doctor/bookings/${bookingId}/approve`, doctor.token, { method: 'PATCH', body: '{}' });
    check('the doctor accepts the booking', approved.status === 200, `HTTP ${approved.status} ${msg(approved)}`);

    const reject = await call(`/partner/doctor/bookings/${bookingId}/reject`, doctor.token, { method: 'PATCH', body: '{}' });
    check('rejecting it after accepting is refused', refused(reject) && /cannot cancel/i.test(msg(reject)), `HTTP ${reject.status} ${msg(reject)}`);

    const cancel = await call(`/bookings/${bookingId}/status`, doctor.token, { method: 'POST', body: JSON.stringify({ status: 'CANCELLED', reason: 'Busy' }) });
    check('cancelling it through /bookings is refused', cancel.status === 403, `HTTP ${cancel.status} ${msg(cancel)}`);

    const moved = await call(`/bookings/${bookingId}/reschedule`, doctor.token, {
      method: 'PATCH',
      body: JSON.stringify({ scheduledAt: new Date(Date.now() + 60 * 3_600_000).toISOString() }),
    });
    check('rescheduling it is refused', moved.status === 403 && /cannot reschedule/i.test(msg(moved)), `HTTP ${moved.status} ${msg(moved)}`);

    const incomplete = await call(`/partner/doctor/bookings/${bookingId}/consultation?submit=true`, doctor.token, {
      method: 'POST',
      body: JSON.stringify({ isCompleted: false, incompleteReason: 'Patient not available' }),
    });
    check('submitting the visit as not completed is refused', refused(incomplete) && /cannot cancel/i.test(msg(incomplete)), `HTTP ${incomplete.status} ${msg(incomplete)}`);

    const still = await prisma.doctorBooking.findUnique({ where: { id: bookingId } });
    check('the booking is still accepted and still the doctor’s', still?.status === 'ACCEPTED' && !!still?.doctorId, `${still?.status}`);

    // ── C. Before completion the doctor sees where to go ────────────────────
    console.log('\n=== C. Address and location before and after the visit ===');
    const liveDetail = await call(`/partner/doctor/bookings/${bookingId}`, doctor.token);
    const live = liveDetail.body?.data;
    check(
      'before completion the doctor sees the location',
      liveDetail.status === 200 && live?.location?.lat != null && live?.startLocationLat != null && !live?.patientLocationHidden,
      `HTTP ${liveDetail.status} location=${JSON.stringify(live?.location)}`,
    );

    // ── D. Closing with the patient's OTP pays the doctor fee, once ─────────
    console.log('\n=== D. OTP close pays the doctor fee ===');
    await prisma.doctorBooking.update({ where: { id: bookingId }, data: { completionOtp: '4321' } });

    const intruder = await call(`/partner/doctor/bookings/${bookingId}/close`, otherDoctor.token, { method: 'POST', body: JSON.stringify({ otp: '4321' }) });
    const afterIntruder = await prisma.doctorBooking.findUnique({ where: { id: bookingId } });
    const intruderPaid = await prisma.walletTransaction.count({ where: { staffProfileId: otherDoctor.staffId } });
    check(
      'another doctor holding the OTP cannot close it or be paid',
      refused(intruder) && afterIntruder?.status === 'ACCEPTED' && intruderPaid === 0,
      `HTTP ${intruder.status} ${msg(intruder)}; status ${afterIntruder?.status}; their transactions ${intruderPaid}`,
    );

    const before = Number((await prisma.staffProfile.findUnique({ where: { id: doctor.staffId } }))?.walletBalance ?? 0);
    const closed = await call(`/partner/doctor/bookings/${bookingId}/close`, doctor.token, { method: 'POST', body: JSON.stringify({ otp: '4321' }) });
    const afterClose = Number((await prisma.staffProfile.findUnique({ where: { id: doctor.staffId } }))?.walletBalance ?? 0);
    const priced = await prisma.doctorBooking.findUnique({ where: { id: bookingId } });
    check('the doctor closes the visit with the OTP', closed.status === 200 && priced?.status === 'COMPLETED', `HTTP ${closed.status} ${msg(closed)}`);
    check(
      'the wallet gets ₹1500 — the doctor fee, not the ₹2000 the patient pays',
      afterClose - before === 1500 && Number(priced?.doctorFee) === 1500 && Number(priced?.amount) === 2000,
      `credited ₹${afterClose - before}; fee ${priced?.doctorFee} amount ${priced?.amount}`,
    );

    await call(`/partner/doctor/bookings/${bookingId}/close`, doctor.token, { method: 'POST', body: JSON.stringify({ otp: '4321' }) });
    await call(`/partner/doctor/bookings/${bookingId}/consultation?submit=true`, doctor.token, {
      method: 'POST',
      body: JSON.stringify({ isCompleted: true, summary: 'Done' }),
    });
    const afterRepeat = Number((await prisma.staffProfile.findUnique({ where: { id: doctor.staffId } }))?.walletBalance ?? 0);
    const earnings = await prisma.walletTransaction.findMany({ where: { staffProfileId: doctor.staffId, type: 'EARNING' } });
    check(
      'closing again or submitting afterwards does not pay twice',
      afterRepeat === afterClose && earnings.length === 1 && earnings[0].reference === `TX-EARN-DOCTOR_BOOKING-${bookingId}`,
      `balance ${afterRepeat}; earnings ${earnings.map((e) => `${e.amount}:${e.reference}`).join(', ')}`,
    );

    const ledger = await call('/partner/doctor/wallet/transactions', doctor.token);
    const entry = (ledger.body?.data?.data ?? []).find((t: any) => t.type === 'EARNING');
    check('the doctor’s own ledger lists the earning with its title', ledger.status === 200 && Number(entry?.amount) === 1500 && !!entry?.title, `HTTP ${ledger.status} ${entry?.title} ₹${entry?.amount}`);

    // ── E. After completion: no address, no map ─────────────────────────────
    // The patient's earlier visit (the one turned down in A) is completed too,
    // so the address must not appear anywhere in the response — including the
    // patient's earlier visits listed with it.
    await prisma.doctorBooking.update({ where: { id: pendingId }, data: { status: 'COMPLETED' } });
    const doneDetail = await call(`/partner/doctor/bookings/${bookingId}`, doctor.token);
    const done = doneDetail.body?.data;
    check(
      'after completion the booking detail hides address and coordinates',
      doneDetail.status === 200 &&
        done?.patientLocationHidden === true &&
        done?.startLocationLat === null &&
        done?.startLocationLng === null &&
        (done?.location === null || (done?.location?.lat === null && done?.location?.lng === null)) &&
        done?.address === HIDDEN &&
        !JSON.stringify(done).includes(ADDRESS),
      `hidden=${done?.patientLocationHidden} lat=${done?.startLocationLat} location=${JSON.stringify(done?.location)} address=${done?.address}`,
    );

    const history = await call('/partner/doctor/bookings/history?limit=50', doctor.token);
    const listed = findById(history.body?.data, bookingId);
    check(
      'the doctor’s history list hides them too',
      history.status === 200 && !!listed && listed.patientLocationHidden === true && !JSON.stringify(listed).includes(ADDRESS),
      `HTTP ${history.status} found=${!!listed} ${JSON.stringify(listed ?? {}).slice(0, 160)}`,
    );

    // ── F. Nurse: accepted requests are locked; completed ones hidden ───────
    console.log('\n=== F. Nurse ===');
    const service = await prisma.nursingService.findFirst({ select: { id: true } });
    if (!service) throw new Error('No nursing service exists to attach a test request to');
    const request = await prisma.nursingRequest.create({
      data: {
        patientId: patient.patientProfile!.id,
        nursingServiceId: service.id,
        patientDetails: JSON.stringify({ name: 'Asha', phone: patient.phone, mainConcern: 'Dressing' }),
        address: ADDRESS,
        startLocationLat: 26.9124,
        startLocationLng: 75.7873,
        scheduledAt: new Date(Date.now() + 30 * 3_600_000),
        estimatedPrice: 800,
        paymentMethod: 'COD',
      },
    });
    nursingRequestIds.push(request.id);
    const nurseToken = await login(nurse.phone);

    const accepted = await call(`/partner/nurse/requests/${request.id}/accept`, nurseToken, { method: 'POST', body: '{}' });
    const acceptedRow = await prisma.nursingRequest.findUnique({ where: { id: request.id } });
    check('the nurse accepts the request', accepted.status === 200 && acceptedRow?.nurseId === nurse.staffProfile!.id, `HTTP ${accepted.status} ${msg(accepted)} → ${acceptedRow?.status}`);

    const nurseCancel = await call(`/partner/nurse/requests/${request.id}/status`, nurseToken, { method: 'PATCH', body: JSON.stringify({ status: 'CANCELLED', reason: 'Busy' }) });
    check('cancelling an accepted request is refused', nurseCancel.status === 403, `HTTP ${nurseCancel.status} ${msg(nurseCancel)}`);

    const nurseMove = await call(`/partner/nurse/requests/${request.id}/reschedule`, nurseToken, {
      method: 'POST',
      body: JSON.stringify({ scheduledAt: new Date(Date.now() + 60 * 3_600_000).toISOString() }),
    });
    check('rescheduling an accepted request is refused', nurseMove.status === 403, `HTTP ${nurseMove.status} ${msg(nurseMove)}`);

    const kept = await prisma.nursingRequest.findUnique({ where: { id: request.id } });
    check('the request is still assigned to the nurse at the same time', kept?.nurseId === nurse.staffProfile!.id && kept?.status === acceptedRow?.status && kept?.scheduledAt.getTime() === request.scheduledAt.getTime(), `${kept?.status}`);

    const nurseLive = await call(`/partner/nurse/requests/${request.id}`, nurseToken);
    const nl = nurseLive.body?.data?.request;
    check('before completion the nurse sees the address', nurseLive.status === 200 && JSON.stringify(nl).includes(ADDRESS) && !nl?.patientLocationHidden, `HTTP ${nurseLive.status}`);

    await prisma.nursingRequest.update({ where: { id: request.id }, data: { status: 'COMPLETED' } });
    const nurseDone = await call(`/partner/nurse/requests/${request.id}`, nurseToken);
    const nd = nurseDone.body?.data?.request;
    check(
      'after completion the nurse’s request detail hides address and coordinates',
      nurseDone.status === 200 && nd?.patientLocationHidden === true && !JSON.stringify(nd).includes(ADDRESS) && !JSON.stringify(nd).includes('26.9124'),
      `HTTP ${nurseDone.status} ${JSON.stringify(nd ?? {}).slice(0, 200)}`,
    );

    const nurseList = await call('/partner/nurse/requests?status=COMPLETED&limit=50', nurseToken);
    const nurseListed = findById(nurseList.body?.data, request.id);
    check(
      'the nurse’s request list hides them too',
      nurseList.status === 200 && !!nurseListed && nurseListed.patientLocationHidden === true && !JSON.stringify(nurseListed).includes(ADDRESS),
      `HTTP ${nurseList.status} found=${!!nurseListed}`,
    );
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const staff = await retryDb(() => prisma.staffProfile.findMany({ where: { userId: { in: [...doctorUserIds, nurse.id] } }, select: { id: true } }));
      const staffIds = staff.map((s) => s.id);
      const bookings = await retryDb(() => prisma.serviceBooking.findMany({ where: { patientId: patient.patientProfile!.id }, select: { id: true } }));
      const bookingIds = bookings.map((b) => b.id);
      await retryDb(() => prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } }));
      await retryDb(() => prisma.walletTransaction.deleteMany({ where: { OR: [{ staffProfileId: { in: staffIds } }, { bookingId: { in: bookingIds } }, { doctorBookingId: { in: bookingIds } }, { nursingRequestId: { in: nursingRequestIds } }] } }));
      await retryDb(() => prisma.bookingPaymentSplit.deleteMany({ where: { bookingId: { in: bookingIds } } })).catch(() => undefined);
      await retryDb(() => prisma.medication.deleteMany({ where: { consultationSummary: { bookingId: { in: bookingIds } } } })).catch(() => undefined);
      await retryDb(() => prisma.consultationSummary.deleteMany({ where: { bookingId: { in: bookingIds } } })).catch(() => undefined);
      await retryDb(() => prisma.doctorBookingTimeline.deleteMany({ where: { bookingId: { in: bookingIds } } })).catch(() => undefined);
      await retryDb(() => prisma.doctorBooking.deleteMany({ where: { id: { in: bookingIds } } }));
      await retryDb(() => prisma.nursingRequestTimeline.deleteMany({ where: { nursingRequestId: { in: nursingRequestIds } } }));
      await retryDb(() => prisma.nursingRequest.deleteMany({ where: { id: { in: nursingRequestIds } } }));
      await retryDb(() => prisma.adminNotification.deleteMany({ where: { entityId: { in: [...bookingIds, ...nursingRequestIds, ...doctorUserIds, ...staffIds] } } }));
      await retryDb(() => prisma.crmLead.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.checkoutIntent.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.serviceBooking.deleteMany({ where: { id: { in: bookingIds } } }));
      const userIds = [patient.id, nurse.id, ...doctorUserIds];
      await retryDb(() => prisma.notification.deleteMany({ where: { userId: { in: userIds } } }));
      await retryDb(() => prisma.user.deleteMany({ where: { id: { in: userIds } } }));
      await call(`/admin/locations/${area.id}`, adminToken, { method: 'DELETE' });
      console.log(`  removed ${userIds.length} users, ${bookingIds.length} bookings, ${nursingRequestIds.length} nursing request(s) and the test area`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
