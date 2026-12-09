/**
 * End-to-end check of the admin provider page and doctor commission, through the API.
 *
 *  - an admin onboards a doctor with a ₹1500 fee and ₹500 commission, and the
 *    patient-facing doctor list and detail show ₹2000;
 *  - the admin changes fee and commission later, and patients see the new price;
 *  - a patient books the doctor (POST /bookings); the booking keeps the split;
 *  - the doctor completes it and their wallet receives only the doctor fee;
 *  - a reschedule and a cancellation with a reason appear in the provider's history;
 *  - an admin applies a penalty against a booking, with a reason: the balance
 *    drops, the provider is notified, and the provider's own wallet shows it as
 *    a penalty with the reason; a credit does the opposite;
 *  - bad input and non-admins are refused.
 *
 * Everything it creates is deleted again, even when a check fails.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, Role } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();
const PASSWORD = 'ProvDetail#2026';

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

(async () => {
  await retryDb(() => prisma.$queryRaw`SELECT 1`);
  const stamp = rand();
  const hash = await bcrypt.hash(PASSWORD, 10);
  const adminToken = await login('admin@docnity.com', 'admin123');

  // A serviced area around the test address, so bookings pass the area gate.
  // Made through the admin API, as an admin would: that is what refreshes the
  // cached list of areas the booking check reads.
  const areaRes = await call('/admin/locations', adminToken, {
    method: 'POST',
    body: JSON.stringify({ name: `E2E Doc Area ${stamp}`, city: 'E2E Jaipur', centerLat: 26.9124, centerLng: 75.7873, radiusKm: 20, isActive: true }),
  });
  const area = areaRes.body?.data?.location as { id: string };
  if (!area?.id) throw new Error(`Could not create the test area: ${JSON.stringify(areaRes.body).slice(0, 200)}`);
  const patient = await prisma.user.create({
    data: { name: 'E2E Doc Patient', phone: `77${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
    include: { patientProfile: true },
  });
  const otherStaff = await prisma.user.create({
    data: { name: 'E2E Other Nurse', phone: `78${stamp}`, passwordHash: hash, role: Role.STAFF, staffProfile: { create: { staffType: 'NURSE', verificationStatus: 'APPROVED' } } },
    include: { staffProfile: true },
  });

  let doctorUserId = '';
  let doctorStaffId = '';

  try {
    // ── A. Onboarding with a commission ────────────────────────────────────
    console.log('\n=== A. Doctor fee + Docnity commission ===');
    const created = await call('/admin/staff', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        name: `E2E Dr Commission ${stamp}`,
        phone: `79${stamp}`,
        type: 'DOCTOR',
        password: PASSWORD,
        consultationFee: 1500,
        platformCommission: 500,
        isOnline: true,
        verificationStatus: 'APPROVED',
      }),
    });
    doctorUserId = created.body?.data?.user?.id ?? '';
    doctorStaffId = created.body?.data?.user?.staffProfile?.id ?? '';
    const dp = created.body?.data?.user?.staffProfile?.doctorProfile;
    check('admin onboards a doctor with fee 1500 and commission 500', created.status === 201 && dp?.consultationFee === 1500 && dp?.platformCommission === 500, `HTTP ${created.status} fee=${dp?.consultationFee} commission=${dp?.platformCommission}`);
    if (!doctorUserId) throw new Error('doctor not created');

    const list = await call('/doctor?includeOffline=true&limit=500', null);
    const listed = (list.body?.data?.doctors ?? list.body?.doctors ?? []).find((d: any) => d.id === doctorStaffId);
    check('patients see ₹2000 in the doctor list', listed?.consultationFee === 2000 && listed?.doctorProfile?.consultationFee === 2000, `list ${listed?.consultationFee} / profile ${listed?.doctorProfile?.consultationFee}`);

    const detail = await call(`/doctor/${doctorStaffId}`, null);
    const shown = detail.body?.data?.doctor ?? detail.body?.data ?? detail.body;
    check('patients see ₹2000 on the doctor page', shown?.consultationFee === 2000 && shown?.doctorProfile?.doctorFee === 1500, `${shown?.consultationFee} (doctor fee ${shown?.doctorProfile?.doctorFee})`);

    // ── B. Changing pricing later ──────────────────────────────────────────
    console.log('\n=== B. Admin changes the pricing ===');
    const repriced = await call(`/admin/providers/${doctorUserId}/doctor-pricing`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ consultationFee: 1600, platformCommission: 600 }),
    });
    check('admin changes fee to 1600 and commission to 600', repriced.status === 200 && repriced.body?.data?.patientPrice === 2200, JSON.stringify(repriced.body?.data));
    const detail2 = await call(`/doctor/${doctorStaffId}`, null);
    const shown2 = detail2.body?.data?.doctor ?? detail2.body?.data ?? detail2.body;
    check('patients now see ₹2200', shown2?.consultationFee === 2200, `${shown2?.consultationFee}`);

    const negative = await call(`/admin/providers/${doctorUserId}/doctor-pricing`, adminToken, { method: 'PATCH', body: JSON.stringify({ platformCommission: -5 }) });
    check('a negative commission is refused', negative.status === 400, `HTTP ${negative.status}`);
    const nurseRepriced = await call(`/admin/providers/${otherStaff.id}/doctor-pricing`, adminToken, { method: 'PATCH', body: JSON.stringify({ consultationFee: 100 }) });
    check('pricing a non-doctor is refused', nurseRepriced.status === 400, `HTTP ${nurseRepriced.status}`);

    // ── C. A booking keeps its split; the doctor earns only the fee ─────────
    console.log('\n=== C. Booking and payout ===');
    const patientToken = await login(`77${stamp}`);
    const doctorToken = await login(`79${stamp}`);
    const book = (hoursAhead: number) =>
      call('/bookings', patientToken, {
        method: 'POST',
        body: JSON.stringify({
          serviceType: 'DOCTOR_VISIT',
          scheduledAt: new Date(Date.now() + hoursAhead * 3_600_000).toISOString(),
          startLocationLat: 26.9124,
          startLocationLng: 75.7873,
          staffId: doctorStaffId,
          amount: 2200,
          paymentMethod: 'COD',
          notes: JSON.stringify({ patientName: 'Asha', concern: 'Fever', consultationMode: 'Home Visit' }),
        }),
      });

    const b1 = await book(26);
    const bookingA = b1.body?.data?.booking?.id ?? b1.body?.data?.id;
    check('patient books the doctor', b1.status === 201 && !!bookingA, `HTTP ${b1.status} ${JSON.stringify(b1.body).slice(0, 180)}`);
    const docBooking = bookingA
      ? await waitUntil(() => prisma.doctorBooking.findUnique({ where: { id: bookingA } }), (v) => !!v)
      : null;
    check('the booking keeps the split: fee 1600, commission 600, patient pays 2200', Number(docBooking?.doctorFee) === 1600 && Number(docBooking?.platformCommission) === 600 && Number(docBooking?.amount) === 2200, `fee ${docBooking?.doctorFee} commission ${docBooking?.platformCommission} amount ${docBooking?.amount}`);

    // Changing pricing after booking must not change what this booking pays.
    await call(`/admin/providers/${doctorUserId}/doctor-pricing`, adminToken, { method: 'PATCH', body: JSON.stringify({ consultationFee: 1900 }) });

    const before = await prisma.staffProfile.findUnique({ where: { id: doctorStaffId }, select: { walletBalance: true } });
    const done = await call(`/bookings/${bookingA}/status`, doctorToken, { method: 'POST', body: JSON.stringify({ status: 'COMPLETED' }) });
    const after = await prisma.staffProfile.findUnique({ where: { id: doctorStaffId }, select: { walletBalance: true } });
    const earned = Number(after?.walletBalance) - Number(before?.walletBalance);
    check('the doctor completes the visit', done.status === 200, `HTTP ${done.status} ${done.body?.message ?? ''}`);
    check('the doctor wallet gets ₹1600 — the fee at booking time, not ₹2200', earned === 1600, `credited ₹${earned}`);
    const earning = await prisma.walletTransaction.findFirst({ where: { staffProfileId: doctorStaffId, type: 'EARNING' } });
    check('the earning is recorded against the doctor booking', earning?.doctorBookingId === bookingA && earning?.reference === `TX-EARN-DOCTOR_BOOKING-${bookingA}`, `${earning?.reference}`);

    // ── D. History: reschedule and cancellation ────────────────────────────
    console.log('\n=== D. Booking history ===');
    const b2 = await book(50);
    const bookingB = b2.body?.data?.booking?.id ?? b2.body?.data?.id;
    const originalTime = (await prisma.serviceBooking.findUnique({ where: { id: bookingB } }))?.scheduledAt;
    const newTime = new Date(Date.now() + 74 * 3_600_000);
    const moved = await call(`/bookings/${bookingB}/reschedule`, patientToken, { method: 'PATCH', body: JSON.stringify({ scheduledAt: newTime.toISOString() }) });
    check('patient reschedules a booking', moved.status === 200, `HTTP ${moved.status} ${moved.body?.message ?? ''}`);

    const b3 = await book(98);
    const bookingC = b3.body?.data?.booking?.id ?? b3.body?.data?.id;
    const cancelled = await call(`/bookings/${bookingC}/status`, patientToken, { method: 'POST', body: JSON.stringify({ status: 'CANCELLED', reason: 'Feeling better now' }) });
    check('patient cancels a booking with a reason', cancelled.status === 200, `HTTP ${cancelled.status}`);

    const history = await waitUntil(
      () => call(`/admin/providers/${doctorUserId}/bookings?filter=ALL&limit=50`, adminToken),
      (r) => (r.body?.data?.items ?? []).some((i: any) => i.id === bookingB && i.rescheduleCount > 0) && (r.body?.data?.items ?? []).some((i: any) => i.id === bookingC && i.cancelReason),
    );
    const items: any[] = history.body?.data?.items ?? [];
    const itemA = items.find((i) => i.id === bookingA);
    const itemB = items.find((i) => i.id === bookingB);
    const itemC = items.find((i) => i.id === bookingC);
    check('history lists all three bookings once each', history.status === 200 && items.filter((i) => [bookingA, bookingB, bookingC].includes(i.id)).length === 3 && items.length === 3, `${items.length} items`);
    check('the completed visit shows its fee split', itemA?.status === 'COMPLETED' && itemA?.kind === 'DOCTOR' && itemA?.doctorFee === 1600 && itemA?.platformCommission === 600, `${itemA?.status} ${itemA?.kind} ${itemA?.doctorFee}/${itemA?.platformCommission}`);
    const ev = itemB?.events?.find((e: any) => e.kind === 'RESCHEDULED');
    check('the reschedule shows from and to, and who did it', itemB?.rescheduleCount === 1 && ev?.actor === 'PATIENT' && Date.parse(ev?.toAt) === newTime.getTime() && originalTime != null && Date.parse(ev?.fromAt) === originalTime.getTime(), JSON.stringify(ev));
    check('the cancellation shows its reason', itemC?.status === 'CANCELLED' && itemC?.cancelReason === 'Feeling better now', `${itemC?.status} "${itemC?.cancelReason}"`);
    const counts = history.body?.data?.counts;
    check('filter counts add up', counts?.COMPLETED === 1 && counts?.CANCELLED === 1 && counts?.RESCHEDULED === 1, JSON.stringify(counts));
    const onlyCancelled = await call(`/admin/providers/${doctorUserId}/bookings?filter=CANCELLED`, adminToken);
    check('the cancelled filter returns only the cancellation', (onlyCancelled.body?.data?.items ?? []).length === 1 && onlyCancelled.body.data.items[0].id === bookingC);

    // ── E. Penalty and credit ──────────────────────────────────────────────
    console.log('\n=== E. Penalty and credit ===');
    const balanceBefore = Number((await prisma.staffProfile.findUnique({ where: { id: doctorStaffId } }))?.walletBalance);
    const penalty = await call(`/admin/providers/${doctorUserId}/penalty`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ amount: 250, reason: 'Arrived 40 minutes late without informing the patient', bookingId: bookingA }),
    });
    check('admin applies a ₹250 penalty against a visit', penalty.status === 201 && penalty.body?.data?.balance === balanceBefore - 250, `HTTP ${penalty.status} balance ${penalty.body?.data?.balance} (was ${balanceBefore})`);
    const penRow = await prisma.walletTransaction.findFirst({ where: { staffProfileId: doctorStaffId, type: 'DEDUCTION' } });
    check('the penalty is stored with its reason, admin and booking', penRow?.note === 'Arrived 40 minutes late without informing the patient' && !!penRow?.createdByUserId && penRow?.doctorBookingId === bookingA, `${penRow?.note} by ${penRow?.createdByUserId} on ${penRow?.doctorBookingId}`);

    const notice = await waitUntil(() => prisma.notification.findFirst({ where: { userId: doctorUserId, title: { contains: 'Penalty' } } }), (n) => !!n);
    check('the provider is notified with the amount and reason', !!notice?.body.includes('₹250') && !!notice?.body.includes('Arrived 40 minutes late'), notice?.body ?? 'no notification');

    const ownWallet = await call('/wallet/summary', doctorToken);
    const ownEntry = (ownWallet.body?.data?.recentTransactions ?? []).find((t: any) => t.type === 'DEDUCTION');
    check("the provider's own wallet shows it as a penalty with the reason, as money out", ownWallet.status === 200 && ownEntry?.title === 'Penalty' && ownEntry?.direction === 'debit' && ownEntry?.description === 'Arrived 40 minutes late without informing the patient', JSON.stringify(ownEntry ?? ownWallet.body).slice(0, 200));

    const historyAfter = await call(`/admin/providers/${doctorUserId}/bookings?filter=COMPLETED`, adminToken);
    const withPenalty = (historyAfter.body?.data?.items ?? []).find((i: any) => i.id === bookingA);
    check('the penalty shows against the visit in the history', withPenalty?.penalties?.[0]?.amount === 250 && withPenalty?.penalties?.[0]?.reason?.startsWith('Arrived'), JSON.stringify(withPenalty?.penalties));

    const credit = await call(`/admin/providers/${doctorUserId}/credit`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ amount: 100, reason: 'Penalty partly reversed after review' }),
    });
    check('admin credits ₹100 back', credit.status === 201 && credit.body?.data?.balance === balanceBefore - 150, `balance ${credit.body?.data?.balance}`);

    const ledger = await call(`/admin/providers/${doctorUserId}/wallet`, adminToken);
    const ledgerItems: any[] = ledger.body?.data?.items ?? [];
    const credRow = ledgerItems.find((i) => i.type === 'BONUS');
    const penLedger = ledgerItems.find((i) => i.type === 'DEDUCTION');
    check('the admin ledger names each entry and who made it', credRow?.title === 'Credit from Docnity' && !!credRow?.createdByName && penLedger?.title === 'Penalty' && penLedger?.linkedBookingId === bookingA, `${credRow?.title} by ${credRow?.createdByName}; ${penLedger?.title} on ${penLedger?.linkedBookingId}`);

    const overview = await call(`/admin/providers/${doctorUserId}`, adminToken);
    const o = overview.body?.data;
    check('the overview adds it all up', overview.status === 200 && o?.wallet?.penaltiesTotal === 250 && o?.wallet?.penaltiesCount === 1 && o?.wallet?.lifetimeEarnings === 1600 && o?.stats?.completed === 1 && o?.stats?.cancelled === 1 && o?.stats?.rescheduled === 1 && o?.doctor?.pricing?.patientPrice === 2500, JSON.stringify({ wallet: o?.wallet, stats: o?.stats, pricing: o?.doctor?.pricing }).slice(0, 300));

    // ── F. Refusals ────────────────────────────────────────────────────────
    console.log('\n=== F. Refusals ===');
    const noReason = await call(`/admin/providers/${doctorUserId}/penalty`, adminToken, { method: 'POST', body: JSON.stringify({ amount: 10, reason: '' }) });
    check('a penalty without a reason is refused', noReason.status === 400, `HTTP ${noReason.status}`);
    const zero = await call(`/admin/providers/${doctorUserId}/penalty`, adminToken, { method: 'POST', body: JSON.stringify({ amount: 0, reason: 'Nothing' }) });
    check('a zero penalty is refused', zero.status === 400, `HTTP ${zero.status}`);
    const wrongBooking = await call(`/admin/providers/${otherStaff.id}/penalty`, adminToken, { method: 'POST', body: JSON.stringify({ amount: 10, reason: 'Not their visit', bookingId: bookingA }) });
    check("a penalty on another provider's booking is refused", wrongBooking.status === 400, `HTTP ${wrongBooking.status} ${wrongBooking.body?.message ?? ''}`);
    const asPatient = await call(`/admin/providers/${doctorUserId}/penalty`, patientToken, { method: 'POST', body: JSON.stringify({ amount: 10, reason: 'Sneaky' }) });
    check('a non-admin cannot apply penalties', asPatient.status === 403, `HTTP ${asPatient.status}`);
    const unknown = await call(`/admin/providers/${patient.id}`, adminToken);
    check('a patient id is not a provider', unknown.status === 404, `HTTP ${unknown.status}`);
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const bookings = await retryDb(() => prisma.serviceBooking.findMany({ where: { patientId: patient.patientProfile!.id }, select: { id: true } }));
      const ids = bookings.map((b) => b.id);
      const staffIds = [doctorStaffId, otherStaff.staffProfile!.id].filter(Boolean);
      await retryDb(() => prisma.bookingEvent.deleteMany({ where: { bookingId: { in: ids } } }));
      await retryDb(() => prisma.walletTransaction.deleteMany({ where: { OR: [{ staffProfileId: { in: staffIds } }, { bookingId: { in: ids } }, { doctorBookingId: { in: ids } }] } }));
      await retryDb(() => prisma.bookingPaymentSplit.deleteMany({ where: { bookingId: { in: ids } } })).catch(() => undefined);
      await retryDb(() => prisma.doctorBookingTimeline.deleteMany({ where: { bookingId: { in: ids } } })).catch(() => undefined);
      await retryDb(() => prisma.doctorBooking.deleteMany({ where: { id: { in: ids } } }));
      await retryDb(() => prisma.adminNotification.deleteMany({ where: { entityId: { in: [...ids, doctorUserId, doctorStaffId].filter(Boolean) } } }));
      await retryDb(() => prisma.crmLead.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.checkoutIntent.deleteMany({ where: { userId: patient.id } }));
      await retryDb(() => prisma.serviceBooking.deleteMany({ where: { id: { in: ids } } }));
      const userIds = [patient.id, otherStaff.id, doctorUserId].filter(Boolean);
      await retryDb(() => prisma.notification.deleteMany({ where: { userId: { in: userIds } } }));
      await retryDb(() => prisma.user.deleteMany({ where: { id: { in: userIds } } }));
      await call(`/admin/locations/${area.id}`, adminToken, { method: 'DELETE' });
      console.log(`  removed ${ids.length} booking(s), ${userIds.length} users and 1 area`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
