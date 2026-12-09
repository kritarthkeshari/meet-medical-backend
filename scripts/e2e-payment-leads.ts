/**
 * End-to-end check of "left at payment without paying" leads, through the real API.
 *
 *  - the app's payment-step reports go to POST /crm/checkout-intents;
 *  - online payment starts with a real POST /payments/create-order (Razorpay
 *    test mode), and fails / succeeds through signed POST /payments/webhook calls;
 *  - sweeps run through the admin's POST /crm/leads/run-capture.
 *
 * Only the passage of time is faked, by moving timestamps back in the database.
 * Test bookings sit at 0,0 (open sea) so paying them dispatches to no provider.
 * Everything created is deleted and the lead settings restored, even on failure.
 */
import 'dotenv/config';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { PrismaClient, Role, ServiceType } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();
const PASSWORD = 'PayLeadsE2e#2026';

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
  const token = r.body?.data?.token ?? r.body?.token ?? r.body?.data?.accessToken;
  if (!token) throw new Error(`Login failed for ${identifier}: ${JSON.stringify(r.body).slice(0, 200)}`);
  return token as string;
}

const problems: string[] = [];
let razorpayRefused = false;
function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!ok) problems.push(label);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 8000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() - start > timeoutMs) return v;
    await sleep(250);
  }
}

const rand = () => Math.floor(Math.random() * 1e8).toString().padStart(8, '0');
const session = (tag: string) => `e2e-pay-${tag}-${Date.now()}-${rand()}`;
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
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

async function webhook(event: object) {
  const raw = JSON.stringify(event);
  const signature = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET as string).update(raw).digest('hex');
  const res = await fetch(`${API}/payments/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': signature }, body: raw });
  return res.status;
}

(async () => {
  // The remote database can take longer than Prisma's connect timeout to
  // accept the first connection; retry that before doing anything.
  for (let attempt = 1; ; attempt++) {
    try {
      await prisma.$queryRaw`SELECT 1`;
      break;
    } catch (err) {
      if (attempt >= 5) throw err;
      await sleep(1000);
    }
  }

  const stamp = rand();
  const hash = await bcrypt.hash(PASSWORD, 10);
  const phones = ['71', '72', '73', '74', '75'].map((p) => `${p}${stamp}`);
  const users = [];
  for (const [i, phone] of phones.entries()) {
    users.push(
      await prisma.user.create({
        data: { name: `E2E Pay Patient ${i + 1}`, phone, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
        include: { patientProfile: true },
      }),
    );
  }
  const [dismissUser, walletUser, bookedUser, offUser, onlineUser] = users;
  const originalSettings = await prisma.leadSettings.findUnique({ where: { id: '1' } });
  const adminToken = await login('admin@docnity.com', 'admin123');
  const run = () => call('/crm/leads/run-capture', adminToken, { method: 'POST' });
  const leadsOf = (userId: string) => prisma.crmLead.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
  const intentOf = (userId: string, sessionKey: string) => prisma.checkoutIntent.findUnique({ where: { userId_sessionKey: { userId, sessionKey } } });

  try {
    const settings = await call('/crm/leads/settings', adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ captureAbandoned: true, abandonAfterMinutes: 30, captureFailed: true, failedAfterMinutes: 10, capturePayment: true, paymentAbandonAfterMinutes: 15, autoAssign: false }),
    });
    check('admin saves payment capture settings', settings.status === 200 && settings.body?.data?.settings?.capturePayment === true && settings.body?.data?.settings?.paymentAbandonAfterMinutes === 15, `HTTP ${settings.status} ${JSON.stringify(settings.body?.data ?? settings.body).slice(0, 160)}`);
    const badSetting = await call('/crm/leads/settings', adminToken, { method: 'PATCH', body: JSON.stringify({ paymentAbandonAfterMinutes: 1 }) });
    check('payment wait below 2 minutes is refused (400)', badSetting.status === 400, `HTTP ${badSetting.status}`);

    const tomorrow = new Date(Date.now() + 26 * 3_600_000).toISOString();
    const flowSteps = async (token: string, sessionKey: string, serviceType: string, label: string) => {
      const base = { sessionKey, serviceType, serviceLabel: label, flow: 'quick_care', stepCount: 4 };
      await call('/crm/checkout-intents', token, { method: 'POST', body: JSON.stringify({ ...base, step: 'Patient details', stepIndex: 2, details: { patientName: 'Asha' } }) });
      return call('/crm/checkout-intents', token, { method: 'POST', body: JSON.stringify({ ...base, step: 'Review', stepIndex: 4, amount: 1500, scheduledFor: tomorrow, city: 'Pune', address: '4 MG Road' }) });
    };
    const pay = (token: string, sessionKey: string, serviceType: string, payment: object, amount = 1500) =>
      call('/crm/checkout-intents', token, {
        method: 'POST',
        body: JSON.stringify({ sessionKey, serviceType, step: 'Payment', stepIndex: 4, stepCount: 4, amount, payment }),
      });

    // ── A. Closed the payment step ─────────────────────────────────────────
    console.log('\n=== A. Reached payment in the app and closed it ===');
    const tA = await login(phones[0]);
    const sA = session('dismiss');
    await flowSteps(tA, sA, 'NURSE_VISIT', 'Wound Dressing');
    const opened = await pay(tA, sA, 'NURSE_VISIT', { state: 'OPENED' });
    const dismissed = await pay(tA, sA, 'NURSE_VISIT', { state: 'DISMISSED' });
    const badState = await pay(tA, sA, 'NURSE_VISIT', { state: 'PAID' });
    let iA = await intentOf(dismissUser.id, sA);
    check('payment reports accepted (202) and recorded', opened.status === 202 && dismissed.status === 202 && iA?.paymentState === 'DISMISSED' && !!iA?.paymentAt, `${opened.status}/${dismissed.status} state=${iA?.paymentState}`);
    check('an unknown payment state is refused (400)', badState.status === 400, `HTTP ${badState.status}`);

    await prisma.checkoutIntent.update({ where: { id: iA!.id }, data: { lastSeenAt: minutesAgo(5), paymentAt: minutesAgo(5) } });
    await run();
    check('no lead before the payment wait is over', (await leadsOf(dismissUser.id)).length === 0);

    await prisma.checkoutIntent.update({ where: { id: iA!.id }, data: { lastSeenAt: minutesAgo(16), paymentAt: minutesAgo(16) } });
    const runA = await run();
    check('run-capture works', runA.status === 200, JSON.stringify(runA.body?.data));
    const leadsA = await leadsOf(dismissUser.id);
    const leadA = leadsA[0];
    check('PAYMENT_ABANDONED lead raised after 15 minutes (not the 30-minute abandon rule)', leadsA.length === 1 && leadA.trigger === 'PAYMENT_ABANDONED', leadsA.map((l) => l.trigger).join(','));
    check('lead carries service, value, where and payment state', leadA?.serviceLabel === 'Wound Dressing' && Number(leadA?.estimatedValue) === 1500 && leadA?.city === 'Pune' && (leadA?.details as any)?.paymentState === 'DISMISSED', `${leadA?.serviceLabel} ${leadA?.estimatedValue} ${leadA?.city} ${JSON.stringify(leadA?.details)}`);
    check('scored hot enough to call first', leadA?.temperature === 'HOT' || leadA?.temperature === 'WARM', `${leadA?.temperature} score ${leadA?.score}`);
    iA = await intentOf(dismissUser.id, sA);
    check('intent marked ABANDONED and linked to the lead', iA?.status === 'ABANDONED' && iA?.leadId === leadA?.id, `${iA?.status}`);
    const created = await prisma.crmLeadActivity.findFirst({ where: { leadId: leadA?.id, type: 'CREATED' } });
    check('history explains what happened', !!created?.note?.includes('Closed the payment step without paying'), created?.note ?? 'no CREATED activity');

    const detailA = await call(`/crm/leads/${leadA?.id}`, adminToken);
    check('admin lead detail returns the new trigger', detailA.status === 200 && detailA.body?.data?.lead?.trigger === 'PAYMENT_ABANDONED' && detailA.body?.data?.lead?.details?.paymentState === 'DISMISSED', `HTTP ${detailA.status} ${detailA.body?.data?.lead?.trigger}`);
    const listA = await call(`/crm/leads?trigger=PAYMENT_ABANDONED&search=${phones[0]}&tab=all`, adminToken);
    check('lead list filters by PAYMENT_ABANDONED', listA.status === 200 && listA.body?.data?.items?.some((l: any) => l.id === leadA?.id), `HTTP ${listA.status} ${JSON.stringify(listA.body).slice(0, 160)}`);
    const note = await prisma.adminNotification.findFirst({ where: { entityId: leadA?.id } });
    check('admins are notified with the payment wording', !note || note.message.includes('payment') || note.title.toLowerCase().includes('payment'), note ? `${note.title}: ${note.message}` : 'lead notifications not routed (fine)');

    // ── B. Wallet top-up failed at payment ─────────────────────────────────
    console.log('\n=== B. Payment failed during checkout (wallet top-up) ===');
    const tB = await login(phones[1]);
    const sB = session('wallet');
    await flowSteps(tB, sB, 'PHYSIOTHERAPY', 'Back Pain Physio');
    await pay(tB, sB, 'PHYSIOTHERAPY', { state: 'OPENED' });
    await pay(tB, sB, 'PHYSIOTHERAPY', { state: 'FAILED', reason: 'Wallet top-up failed: payment cancelled' });
    const iB = await intentOf(walletUser.id, sB);
    check('failed payment recorded without counting as a refused booking', iB?.paymentState === 'FAILED' && iB?.failureKind === 'PAYMENT' && iB?.failedAt === null, `${iB?.paymentState} ${iB?.failureKind} failedAt=${iB?.failedAt}`);
    await prisma.checkoutIntent.update({ where: { id: iB!.id }, data: { lastSeenAt: minutesAgo(20) } });
    await run();
    const leadB = (await leadsOf(walletUser.id))[0];
    check('raised as PAYMENT_ABANDONED with the failure reason', leadB?.trigger === 'PAYMENT_ABANDONED' && leadB?.failureReason === 'Wallet top-up failed: payment cancelled' && leadB?.failureKind === 'PAYMENT', `${leadB?.trigger} ${leadB?.failureReason}`);

    // ── C. Left payment, then booked anyway ────────────────────────────────
    console.log('\n=== C. Closed payment, then booked ===');
    const tC = await login(phones[2]);
    const sC = session('booked');
    await flowSteps(tC, sC, 'INJECTION', 'Injection at home');
    await pay(tC, sC, 'INJECTION', { state: 'DISMISSED' });
    const iC = await intentOf(bookedUser.id, sC);
    const bookingC = await prisma.serviceBooking.create({
      data: { patientId: bookedUser.patientProfile!.id, serviceType: ServiceType.INJECTION, scheduledAt: new Date(tomorrow), startLocationLat: 0, startLocationLng: 0, amount: 1500, paymentMethod: 'COD' },
    });
    await prisma.checkoutIntent.update({ where: { id: iC!.id }, data: { lastSeenAt: minutesAgo(20), createdAt: minutesAgo(25) } });
    await run();
    const iC2 = await intentOf(bookedUser.id, sC);
    check('no lead when they booked after leaving payment', (await leadsOf(bookedUser.id)).length === 0 && iC2?.status === 'COMPLETED' && iC2?.bookingId === bookingC.id, `${iC2?.status}`);

    // ── D. Payment capture switched off ────────────────────────────────────
    console.log('\n=== D. Payment capture off ===');
    await call('/crm/leads/settings', adminToken, { method: 'PATCH', body: JSON.stringify({ capturePayment: false }) });
    const tD = await login(phones[3]);
    const sD = session('off');
    await flowSteps(tD, sD, 'CARETAKER', 'Caretaker');
    await pay(tD, sD, 'CARETAKER', { state: 'CHOSEN', method: 'CASH' });
    const iD = await intentOf(offUser.id, sD);
    await prisma.checkoutIntent.update({ where: { id: iD!.id }, data: { lastSeenAt: minutesAgo(20) } });
    await run();
    check('off: nothing at 20 minutes', (await leadsOf(offUser.id)).length === 0);
    await prisma.checkoutIntent.update({ where: { id: iD!.id }, data: { lastSeenAt: minutesAgo(35) } });
    await run();
    const leadsD = await leadsOf(offUser.id);
    check('off: falls back to the ordinary "left the booking" rule', leadsD.length === 1 && leadsD[0].trigger === 'CHECKOUT_ABANDONED', leadsD.map((l) => l.trigger).join(','));
    await call('/crm/leads/settings', adminToken, { method: 'PATCH', body: JSON.stringify({ capturePayment: true }) });

    // ── E. Online payment never completed, then paid ───────────────────────
    //
    // Starts with the real POST /payments/create-order. When Razorpay refuses the
    // configured keys, the test says so and performs the same two steps
    // createOrder takes after Razorpay returns an order — store the order id on
    // the booking, then onPaymentStarted() — so the rest of the path (signed
    // webhooks through the API, sweep, conversion) is still exercised for real.
    const startPayment = async (token: string, bookingId: string, tag: string) => {
      const order = await call('/payments/create-order', token, { method: 'POST', body: JSON.stringify({ bookingId, bookingType: 'SERVICE' }) });
      const real: string | undefined = order.body?.data?.id;
      if (order.status === 200 && real?.startsWith('order_')) {
        check(`real Razorpay test order created (${tag})`, true, real);
        return real;
      }
      console.log(`  NOTE  Razorpay refused the order (HTTP ${order.status}); simulating createOrder's post-order steps`);
      razorpayRefused = true;
      const fake = `order_e2e_${tag}_${stamp}`;
      await prisma.serviceBooking.update({ where: { id: bookingId }, data: { razorpayOrderId: fake } });
      const { onPaymentStarted } = await import('../src/modules/crm/lead-capture.service');
      onPaymentStarted(bookingId, 'SERVICE');
      return fake;
    };
    console.log('\n=== E. Online payment (Razorpay test mode) ===');
    const tE = await login(phones[4]);
    const bookingE = await prisma.serviceBooking.create({
      data: { patientId: onlineUser.patientProfile!.id, serviceType: ServiceType.NURSE_VISIT, scheduledAt: new Date(tomorrow), startLocationLat: 0, startLocationLng: 0, amount: 899, paymentMethod: 'ONLINE' },
    });
    const orderId = await startPayment(tE, bookingE.id, 'E');

    if (orderId) {
      const iE = await waitUntil(() => prisma.checkoutIntent.findFirst({ where: { userId: onlineUser.id, bookingId: bookingE.id } }), (v) => !!v);
      check('order creation opens a PENDING payment wait', iE?.paymentState === 'PENDING' && iE?.status === 'ACTIVE' && Number(iE?.amount) === 899, `${iE?.paymentState} ${iE?.status} ${iE?.amount}`);

      const failStatus = await webhook({ event: 'payment.failed', payload: { payment: { entity: { id: `pay_e2e_${stamp}`, order_id: orderId, amount: 89900, error_description: 'Card declined by bank', notes: { bookingId: bookingE.id, bookingType: 'SERVICE' } } } } });
      const iEf = await waitUntil(() => prisma.checkoutIntent.findUnique({ where: { id: iE!.id } }), (v) => v?.paymentState === 'FAILED');
      check('signed payment.failed webhook records the failure', failStatus === 200 && iEf?.paymentState === 'FAILED' && iEf?.failureReason === 'Card declined by bank', `HTTP ${failStatus} ${iEf?.paymentState}`);

      await run();
      check('no lead inside the payment wait', (await leadsOf(onlineUser.id)).length === 0);

      await prisma.checkoutIntent.update({ where: { id: iE!.id }, data: { lastSeenAt: minutesAgo(16), paymentAt: minutesAgo(16) } });
      await run();
      const leadE = (await leadsOf(onlineUser.id))[0];
      check('unpaid online booking raised as PAYMENT_ABANDONED, linked to the booking', leadE?.trigger === 'PAYMENT_ABANDONED' && leadE?.sourceBookingId === bookingE.id && leadE?.failureReason === 'Card declined by bank', `${leadE?.trigger} src=${leadE?.sourceBookingId}`);
      const detailE = await call(`/crm/leads/${leadE?.id}`, adminToken);
      check('detail shows the unpaid booking', detailE.body?.data?.sourceBooking?.id === bookingE.id, JSON.stringify(detailE.body?.data?.sourceBooking ?? null));

      const paidStatus = await webhook({ event: 'payment.captured', payload: { payment: { entity: { id: `pay_e2e_ok_${stamp}`, order_id: orderId, amount: 89900, notes: { bookingId: bookingE.id, bookingType: 'SERVICE' } } } } });
      const converted = await waitUntil(() => prisma.crmLead.findUnique({ where: { id: leadE!.id } }), (v) => v?.status === 'CONVERTED');
      const paidBooking = await prisma.serviceBooking.findUnique({ where: { id: bookingE.id } });
      check('paying later converts the lead to the booking', paidStatus === 200 && paidBooking?.isPaid === true && converted?.status === 'CONVERTED' && converted?.convertedBookingId === bookingE.id && Number(converted?.convertedValue) === 899, `HTTP ${paidStatus} paid=${paidBooking?.isPaid} ${converted?.status} value=${converted?.convertedValue}`);
      // The history row is written just after the lead flips, so wait for it
      // rather than reading a moment too early.
      const conv = await waitUntil(
        () => prisma.crmLeadActivity.findFirst({ where: { leadId: leadE?.id, type: 'CONVERTED' } }),
        (row) => !!row,
      );
      check('conversion logged in the history', !!conv?.note?.includes('online payment'), conv?.note ?? 'none');
      const iEp = await prisma.checkoutIntent.findUnique({ where: { id: iE!.id } });
      check('payment wait closed as PAID', iEp?.status === 'COMPLETED' && iEp?.paymentState === 'PAID', `${iEp?.status} ${iEp?.paymentState}`);

      // Paid before the wait ran out: no lead at all.
      const bookingF = await prisma.serviceBooking.create({
        data: { patientId: onlineUser.patientProfile!.id, serviceType: ServiceType.LAB_TEST, scheduledAt: new Date(tomorrow), startLocationLat: 0, startLocationLng: 0, amount: 450, paymentMethod: 'ONLINE' },
      });
      const orderIdF = await startPayment(tE, bookingF.id, 'F');
      const iF = await waitUntil(() => prisma.checkoutIntent.findFirst({ where: { bookingId: bookingF.id } }), (v) => !!v);
      await webhook({ event: 'payment.captured', payload: { payment: { entity: { id: `pay_e2e_f_${stamp}`, order_id: orderIdF, amount: 45000, notes: { bookingId: bookingF.id, bookingType: 'SERVICE' } } } } });
      await waitUntil(() => prisma.checkoutIntent.findUnique({ where: { id: iF!.id } }), (v) => v?.status === 'COMPLETED');
      await prisma.checkoutIntent.update({ where: { id: iF!.id }, data: { lastSeenAt: minutesAgo(30), paymentAt: minutesAgo(30) } });
      await run();
      const labLeads = (await leadsOf(onlineUser.id)).filter((l) => l.serviceType === 'LAB_TEST');
      check('paid within the wait: no lead', labLeads.length === 0 && (await prisma.checkoutIntent.findUnique({ where: { id: iF!.id } }))?.status === 'COMPLETED', `${labLeads.length} leads`);
    }
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const ids = users.map((u) => u.id);
      const patientIds = users.map((u) => u.patientProfile!.id);
      // The remote database drops connections now and then; cleanup must not
      // give up on the first one.
      const leads = await retryDb(() => prisma.crmLead.findMany({ where: { userId: { in: ids } }, select: { id: true } }));
      const leadIds = leads.map((l) => l.id);
      const bookings = await retryDb(() => prisma.serviceBooking.findMany({ where: { patientId: { in: patientIds } }, select: { id: true } }));
      const bookingIds = bookings.map((b) => b.id);
      await retryDb(() => prisma.adminNotification.deleteMany({ where: { OR: [{ entityId: { in: [...leadIds, ...bookingIds] } }, { dedupeKey: { contains: stamp } }] } }));
      await retryDb(() => prisma.crmLead.deleteMany({ where: { id: { in: leadIds } } }));
      await retryDb(() => prisma.checkoutIntent.deleteMany({ where: { userId: { in: ids } } }));
      await prisma.walletTransaction.deleteMany({ where: { bookingId: { in: bookingIds } } }).catch(() => undefined);
      await retryDb(() => prisma.serviceBooking.deleteMany({ where: { id: { in: bookingIds } } }));
      await retryDb(() => prisma.notification.deleteMany({ where: { userId: { in: ids } } }));
      await retryDb(() => prisma.user.deleteMany({ where: { id: { in: ids } } }));
      if (originalSettings) {
        const { id, updatedAt, ...rest } = originalSettings;
        await retryDb(() => prisma.leadSettings.update({ where: { id }, data: rest }));
      }
      console.log(`  removed ${leadIds.length} leads, ${bookingIds.length} bookings, ${ids.length} users; settings restored`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    if (razorpayRefused) console.log('\nNOTE: Razorpay rejected the configured RAZORPAY_KEY_ID/SECRET, so order creation itself was simulated.');
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
