/**
 * End-to-end check of lead capture and the lead desk, through the real API.
 *
 * Every capture path is driven the way production drives it:
 *  - checkout progress is reported by a patient to POST /crm/checkout-intents;
 *  - a refused booking is a real POST /bookings that the booking service rejects;
 *  - a conversion is a real POST /bookings, and a cancellation a real
 *    POST /bookings/:id/status by the patient;
 *  - sweeps run through the admin's POST /crm/leads/run-capture, the same
 *    function the background worker calls.
 *
 * The only thing faked is the passage of time: timestamps are moved back in the
 * database instead of waiting half an hour for a checkout to count as abandoned.
 *
 * Runs against throwaway patients and a throwaway support agent, and deletes
 * everything it created — users, intents, leads, bookings, notifications — and
 * restores the lead settings, even when a check fails.
 */
import bcrypt from 'bcryptjs';
import { PrismaClient, Role, ServiceType } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();
const PASSWORD = 'LeadsE2e#2026';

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
    /* CSV */
  }
  return { status: res.status, body };
}

async function login(identifier: string) {
  const r = await call('/auth/login', null, {
    method: 'POST',
    body: JSON.stringify(identifier.includes('@') ? { email: identifier, password: PASSWORD } : { phone: identifier, password: PASSWORD }),
  });
  const token = r.body?.data?.token ?? r.body?.token ?? r.body?.data?.accessToken;
  if (!token) throw new Error(`Login failed for ${identifier}: ${JSON.stringify(r.body).slice(0, 200)}`);
  return token as string;
}

const problems: string[] = [];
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
const session = (tag: string) => `e2e-${tag}-${Date.now()}-${rand()}`;

(async () => {
  const stamp = rand();
  const p1Phone = `81${stamp}`;
  const p2Phone = `82${stamp}`;
  const agentEmail = `leads-agent-${stamp}@e2e.docnity.test`;
  const hash = await bcrypt.hash(PASSWORD, 10);

  const adminLogin = await call('/auth/login', null, { method: 'POST', body: JSON.stringify({ email: 'admin@docnity.com', password: 'admin123' }) });
  const adminToken: string = adminLogin.body?.data?.token ?? adminLogin.body?.token;

  const p1 = await prisma.user.create({ data: { name: 'E2E Lead Patient', phone: p1Phone, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } }, include: { patientProfile: true } });
  const p2 = await prisma.user.create({
    data: { name: 'E2E Signup Patient', phone: p2Phone, passwordHash: hash, role: Role.PATIENT, createdAt: new Date(Date.now() - 30 * 3_600_000), patientProfile: { create: {} } },
  });
  const agent = await prisma.user.create({
    data: { name: 'E2E Lead Agent', email: agentEmail, phone: `83${stamp}`, passwordHash: hash, role: Role.SUPPORT_AGENT, supportAgentProfile: { create: { acceptingNew: false } } },
  });
  const originalSettings = await prisma.leadSettings.findUnique({ where: { id: '1' } });

  const leadIds = new Set<string>();
  const run = () => call('/crm/leads/run-capture', adminToken, { method: 'POST' });
  const leadsOf = (userId: string) => prisma.crmLead.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });

  try {
    const p1Token = await login(p1Phone);
    const agentToken = await login(agentEmail);

    // Known capture rules for the run, restored at the end.
    const settingsPatch = await call('/crm/leads/settings', adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ captureAbandoned: true, abandonAfterMinutes: 30, captureFailed: true, failedAfterMinutes: 10, captureCancelled: true, captureSignups: true, signupNoBookingHours: 24, signupLookbackDays: 7, reopenWithinDays: 14, autoAssign: false, hotFirstContactMinutes: 10, firstContactMinutes: 30 }),
    });
    check('admin saves capture settings', settingsPatch.status === 200, `HTTP ${settingsPatch.status}`);

    // ── A. Abandoned checkout ──────────────────────────────────────────────
    console.log('\n=== A. Abandoned checkout, reported by the app ===');
    const s1 = session('nurse');
    const tomorrow = new Date(Date.now() + 26 * 3_600_000);
    const step = (body: object) => call('/crm/checkout-intents', p1Token, { method: 'POST', body: JSON.stringify(body) });

    const r1 = await step({ sessionKey: s1, serviceType: 'NURSE_VISIT', serviceLabel: 'Wound Dressing', flow: 'quick_care', step: 'Patient details', stepIndex: 2, stepCount: 5 });
    const r2 = await step({ sessionKey: s1, serviceType: 'NURSE_VISIT', serviceLabel: 'Wound Dressing', flow: 'quick_care', step: 'Visit address', stepIndex: 3, stepCount: 5, amount: 1200, scheduledFor: tomorrow.toISOString(), city: 'Mumbai', address: '12 Hill Road, Bandra', details: { patientName: 'Asha', relation: 'Mother' } });
    check('patient reports checkout steps (202)', r1.status === 202 && r2.status === 202, `${r1.status}/${r2.status}`);
    const back = await step({ sessionKey: s1, serviceType: 'NURSE_VISIT', step: 'Patient details', stepIndex: 2, stepCount: 5 });
    const i1 = await prisma.checkoutIntent.findUnique({ where: { userId_sessionKey: { userId: p1.id, sessionKey: s1 } } });
    check('going back a step does not lower the furthest step', back.status === 202 && i1?.stepIndex === 3 && i1?.step === 'Visit address', `${i1?.step} ${i1?.stepIndex}`);

    const invalid = await step({ sessionKey: 'short', serviceType: 'NOT_A_SERVICE' });
    check('malformed report is refused (400)', invalid.status === 400, `HTTP ${invalid.status}`);
    const staffReport = await call('/crm/checkout-intents', agentToken, { method: 'POST', body: JSON.stringify({ sessionKey: session('x'), serviceType: 'NURSE_VISIT' }) });
    check('only patients can report checkouts (403 for agent)', staffReport.status === 403, `HTTP ${staffReport.status}`);

    const s0 = session('browse');
    await step({ sessionKey: s0, serviceType: 'INJECTION', flow: 'general', step: 'Service details', stepIndex: 1, stepCount: 4 });

    const early = await run();
    check('run-capture works for admin', early.status === 200, JSON.stringify(early.body?.data));
    check('a fresh checkout is not a lead yet', (await leadsOf(p1.id)).length === 0);

    await prisma.checkoutIntent.updateMany({ where: { userId: p1.id }, data: { lastSeenAt: new Date(Date.now() - 40 * 60_000) } });
    await run();

    let p1Leads = await leadsOf(p1.id);
    const nurseLead = p1Leads.find((l) => l.serviceType === ServiceType.NURSE_VISIT);
    nurseLead && leadIds.add(nurseLead.id);
    check('quiet checkout becomes a CHECKOUT_ABANDONED lead', nurseLead?.trigger === 'CHECKOUT_ABANDONED', nurseLead?.trigger);
    check('lead keeps what they were booking', nurseLead?.serviceLabel === 'Wound Dressing' && nurseLead?.lastStep === 'Visit address' && nurseLead?.stepIndex === 3 && Number(nurseLead?.estimatedValue) === 1200 && nurseLead?.city === 'Mumbai', `${nurseLead?.serviceLabel} ${nurseLead?.lastStep} ${nurseLead?.estimatedValue} ${nurseLead?.city}`);
    check('lead is scored HOT (step 3/5, ₹1200, wanted tomorrow)', nurseLead?.temperature === 'HOT' && nurseLead.score >= 70, `${nurseLead?.temperature} ${nurseLead?.score}`);
    check('HOT lead gets the short first-contact deadline', !!nurseLead?.firstContactDueAt && Math.abs(nurseLead.firstContactDueAt.getTime() - nurseLead.createdAt.getTime() - 10 * 60_000) < 5000);
    check('lead has the patient phone and an open slot', nurseLead?.phone === p1Phone && nurseLead?.openKey === `${p1.id}:NURSE_VISIT`);
    check('a flow abandoned on its first screen is not a lead', !p1Leads.some((l) => l.serviceType === ServiceType.INJECTION));
    const i0 = await prisma.checkoutIntent.findUnique({ where: { userId_sessionKey: { userId: p1.id, sessionKey: s0 } } });
    const i1b = await prisma.checkoutIntent.findUnique({ where: { userId_sessionKey: { userId: p1.id, sessionKey: s1 } } });
    check('intents are marked ABANDONED (linked) and DISMISSED', i1b?.status === 'ABANDONED' && i1b.leadId === nurseLead?.id && i0?.status === 'DISMISSED', `${i1b?.status} ${i0?.status}`);
    const capturedNote = await waitUntil(() => prisma.adminNotification.findFirst({ where: { eventKey: 'lead.captured', entityId: nurseLead?.id } }), (n) => !!n);
    check('admins are notified (lead.captured)', !!capturedNote, capturedNote ? `${capturedNote.priority}: ${capturedNote.message}` : 'none');

    // ── B. Merge ───────────────────────────────────────────────────────────
    console.log('\n=== B. Same patient, same service, again ===');
    const s2 = session('nurse2');
    await step({ sessionKey: s2, serviceType: 'NURSE_VISIT', serviceLabel: 'Wound Dressing', flow: 'quick_care', step: 'Schedule & payment', stepIndex: 4, stepCount: 5, amount: 1200 });
    await prisma.checkoutIntent.update({ where: { userId_sessionKey: { userId: p1.id, sessionKey: s2 } }, data: { lastSeenAt: new Date(Date.now() - 40 * 60_000) } });
    await run();
    p1Leads = await leadsOf(p1.id);
    const merged = p1Leads.filter((l) => l.serviceType === ServiceType.NURSE_VISIT);
    check('second abandonment merges into the open lead', merged.length === 1 && merged[0].attempts === 2 && merged[0].stepIndex === 4, `${merged.length} leads, attempts ${merged[0]?.attempts}, step ${merged[0]?.stepIndex}`);
    check('merge is logged', (await prisma.crmLeadActivity.count({ where: { leadId: nurseLead!.id, type: 'MERGED' } })) === 1);

    // ── C. Refused booking ────────────────────────────────────────────────
    console.log('\n=== C. A booking the server refuses ===');
    const s3 = session('inj');
    const refused = await call('/bookings', p1Token, {
      method: 'POST',
      body: JSON.stringify({
        serviceType: 'INJECTION',
        scheduledAt: tomorrow.toISOString(),
        startLocationLat: 19.06,
        startLocationLng: 72.83,
        amount: 500,
        payments: [{ method: 'WALLET', amount: 500 }],
        notes: JSON.stringify({ patientName: 'E2E Lead Patient', serviceName: 'Injection at Home', address: '12 Hill Road' }),
        checkoutSession: s3,
      }),
    });
    check('booking paid from an empty wallet is refused', refused.status >= 400 && refused.status < 500, `HTTP ${refused.status} ${refused.body?.message}`);
    const i3 = await waitUntil(() => prisma.checkoutIntent.findUnique({ where: { userId_sessionKey: { userId: p1.id, sessionKey: s3 } } }), (v) => !!v);
    check('refusal is recorded on the checkout session', !!i3?.failedAt && i3?.failureKind === 'REJECTED' && !!i3.failureReason, `${i3?.failureKind}: ${i3?.failureReason}`);
    await run();
    check('refusal is held back during the grace period', !(await leadsOf(p1.id)).some((l) => l.serviceType === ServiceType.INJECTION));
    await prisma.checkoutIntent.update({ where: { id: i3!.id }, data: { failedAt: new Date(Date.now() - 15 * 60_000) } });
    await run();
    const injLead = (await leadsOf(p1.id)).find((l) => l.serviceType === ServiceType.INJECTION);
    injLead && leadIds.add(injLead.id);
    check('then becomes a BOOKING_FAILED lead with the reason', injLead?.trigger === 'BOOKING_FAILED' && injLead.failureReason === i3?.failureReason && injLead.lastStep === 'Confirm booking', `${injLead?.trigger} ${injLead?.failureReason}`);

    // ── D. Working leads as admin ─────────────────────────────────────────
    console.log('\n=== D. Admin works the leads ===');
    const list = await call(`/crm/leads?scope=all&tab=open&search=${p1Phone}`, adminToken);
    check('list finds both open leads by phone', list.status === 200 && list.body.data.items.length === 2, `HTTP ${list.status}, ${list.body?.data?.items?.length}`);
    check('HOT lead sorts first', list.body?.data?.items?.[0]?.temperature === 'HOT', list.body?.data?.items?.map((i: any) => i.temperature).join(','));
    check('tab counts are returned', typeof list.body?.data?.counts?.open === 'number' && list.body.data.counts.open === 2, JSON.stringify(list.body?.data?.counts));

    const detail = await call(`/crm/leads/${nurseLead!.id}`, adminToken);
    check('detail shows the checkout journey and history', detail.status === 200 && detail.body.data.journey.length >= 3 && detail.body.data.activities.length >= 2 && detail.body.data.permissions.canAssign === true, `journey ${detail.body?.data?.journey?.length}, activities ${detail.body?.data?.activities?.length}`);

    const noAnswer = await call(`/crm/leads/${nurseLead!.id}/activities`, adminToken, { method: 'POST', body: JSON.stringify({ type: 'CALL', outcome: 'NO_ANSWER', note: 'Rang twice' }) });
    let row = await prisma.crmLead.findUnique({ where: { id: nurseLead!.id } });
    check('unanswered call counts an attempt, keeps NEW', noAnswer.status === 201 && row?.contactAttempts === 1 && row.status === 'NEW' && !!row.firstContactedAt, `${noAnswer.status} ${row?.status} ${row?.contactAttempts}`);
    const callNoOutcome = await call(`/crm/leads/${nurseLead!.id}/activities`, adminToken, { method: 'POST', body: JSON.stringify({ type: 'CALL' }) });
    check('a call without an outcome is refused', callNoOutcome.status === 400, `HTTP ${callNoOutcome.status}`);

    const followUp = new Date(Date.now() + 20 * 3_600_000);
    const connected = await call(`/crm/leads/${nurseLead!.id}/activities`, adminToken, { method: 'POST', body: JSON.stringify({ type: 'CALL', outcome: 'CONNECTED', note: 'Will book after salary', nextFollowUpAt: followUp.toISOString() }) });
    row = await prisma.crmLead.findUnique({ where: { id: nurseLead!.id } });
    check('connected call marks CONTACTED and sets the follow-up', connected.status === 201 && row?.status === 'CONTACTED' && row.nextFollowUpAt?.getTime() === followUp.getTime(), `${row?.status} ${row?.nextFollowUpAt?.toISOString()}`);

    const interested = await call(`/crm/leads/${nurseLead!.id}`, adminToken, { method: 'PATCH', body: JSON.stringify({ status: 'INTERESTED' }) });
    check('status moves to INTERESTED', interested.status === 200 && interested.body.data.lead.status === 'INTERESTED');
    const lostNoReason = await call(`/crm/leads/${nurseLead!.id}`, adminToken, { method: 'PATCH', body: JSON.stringify({ status: 'LOST' }) });
    check('marking lost without a reason is refused', lostNoReason.status === 400, `HTTP ${lostNoReason.status}`);

    const assign = await call('/crm/leads/assign', adminToken, { method: 'POST', body: JSON.stringify({ ids: [injLead!.id], userId: agent.id }) });
    row = await prisma.crmLead.findUnique({ where: { id: injLead!.id } });
    check('admin assigns a lead to an agent', assign.status === 200 && row?.assignedToId === agent.id, `HTTP ${assign.status}`);
    const badAssign = await call('/crm/leads/assign', adminToken, { method: 'POST', body: JSON.stringify({ ids: [injLead!.id], userId: p2.id }) });
    check('cannot assign a lead to a patient', badAssign.status === 400, `HTTP ${badAssign.status}`);

    // ── E. Agent permissions ─────────────────────────────────────────────
    console.log('\n=== E. Support agent ===');
    const mine = await call('/crm/leads?tab=all', agentToken);
    const mineIds = (mine.body?.data?.items ?? []).map((i: any) => i.id);
    check('agent sees their own leads only', mine.status === 200 && mineIds.includes(injLead!.id) && !mineIds.includes(nurseLead!.id), `${mineIds.length} items`);
    await prisma.crmLead.update({ where: { id: nurseLead!.id }, data: { assignedToId: (await prisma.user.findFirst({ where: { email: 'admin@docnity.com' } }))!.id } });
    const othersLead = await call(`/crm/leads/${nurseLead!.id}`, agentToken);
    check("agent cannot open someone else's lead", othersLead.status === 403, `HTTP ${othersLead.status}`);
    await prisma.crmLead.update({ where: { id: nurseLead!.id }, data: { assignedToId: null } });
    const pool = await call('/crm/leads?scope=unassigned', agentToken);
    check('agent sees the unassigned pool', pool.status === 200 && pool.body.data.items.some((i: any) => i.id === nurseLead!.id));
    const workUnclaimed = await call(`/crm/leads/${nurseLead!.id}/activities`, agentToken, { method: 'POST', body: JSON.stringify({ type: 'NOTE', note: 'hi' }) });
    check('agent must claim before working a pool lead', workUnclaimed.status === 403, `HTTP ${workUnclaimed.status}`);
    const claim = await call(`/crm/leads/${nurseLead!.id}/claim`, agentToken, { method: 'POST' });
    check('agent claims it', claim.status === 200 && claim.body.data.lead.assignedToId === agent.id, `HTTP ${claim.status}`);
    const claimAgain = await call(`/crm/leads/${nurseLead!.id}/claim`, adminToken, { method: 'POST' });
    check('a claimed lead cannot be claimed again', claimAgain.status === 400, `HTTP ${claimAgain.status}`);
    const wa = await call(`/crm/leads/${injLead!.id}/activities`, agentToken, { method: 'POST', body: JSON.stringify({ type: 'WHATSAPP', note: 'Sent area-coverage message' }) });
    check('agent logs a WhatsApp on their lead → CONTACTED', wa.status === 201 && wa.body.data.lead.status === 'CONTACTED', `HTTP ${wa.status} ${wa.body?.data?.lead?.status}`);
    const agentSettings = await call('/crm/leads/settings', agentToken, { method: 'PATCH', body: JSON.stringify({ autoAssign: true }) });
    const agentDash = await call('/crm/leads/dashboard', agentToken);
    const agentAssign = await call('/crm/leads/assign', agentToken, { method: 'POST', body: JSON.stringify({ ids: [injLead!.id], userId: null }) });
    check('agent cannot change settings, see the dashboard or reassign (403s)', agentSettings.status === 403 && agentDash.status === 403 && agentAssign.status === 403, `${agentSettings.status}/${agentDash.status}/${agentAssign.status}`);
    const patientList = await call('/crm/leads', p1Token);
    check('patients cannot read leads (403)', patientList.status === 403, `HTTP ${patientList.status}`);

    // ── F. Conversion through a real booking ─────────────────────────────
    console.log('\n=== F. The patient books — lead converts ===');
    const location = await prisma.location.findFirst({ where: { isActive: true } });
    const booked = await call('/bookings', p1Token, {
      method: 'POST',
      body: JSON.stringify({
        serviceType: 'NURSE_VISIT',
        scheduledAt: tomorrow.toISOString(),
        startLocationLat: location?.centerLat ?? 19.06,
        startLocationLng: location?.centerLng ?? 72.83,
        amount: 1200,
        paymentMethod: 'COD',
        notes: JSON.stringify({ patientName: 'E2E Lead Patient', serviceName: 'Wound Dressing' }),
        checkoutSession: s2,
      }),
    });
    const bookingId: string | undefined = booked.body?.data?.booking?.id;
    check('real POST /bookings succeeds', booked.status === 201 && !!bookingId, `HTTP ${booked.status} ${booked.body?.message ?? ''}`);
    if (bookingId) {
      const converted = await waitUntil(() => prisma.crmLead.findUnique({ where: { id: nurseLead!.id } }), (l) => l?.status === 'CONVERTED');
      check('lead converts, linked to the booking and its value', converted?.status === 'CONVERTED' && converted.convertedBookingId === bookingId && Number(converted.convertedValue) === 1200 && converted.openKey === null, `${converted?.status} ${converted?.convertedBookingId}`);
      const intents = await prisma.checkoutIntent.findMany({ where: { userId: p1.id, sessionKey: { in: [s1, s2] } } });
      check('checkout sessions for that service are COMPLETED', intents.every((i) => i.status === 'COMPLETED' && i.bookingId === bookingId), intents.map((i) => i.status).join(','));
      check('the unrelated injection lead is untouched', (await prisma.crmLead.findUnique({ where: { id: injLead!.id } }))?.status === 'CONTACTED');
      const convNote = await waitUntil(() => prisma.adminNotification.findFirst({ where: { eventKey: 'lead.converted', entityId: nurseLead!.id } }), (n) => !!n);
      check('admins are notified (lead.converted)', !!convNote, convNote?.message ?? '');

      // ── G. Cancellation ────────────────────────────────────────────────
      console.log('\n=== G. The patient cancels ===');
      const cancel = await call(`/bookings/${bookingId}/status`, p1Token, { method: 'POST', body: JSON.stringify({ status: 'CANCELLED', reason: 'Found it cheaper nearby' }) });
      check('patient cancels through the app route', cancel.status === 200, `HTTP ${cancel.status} ${cancel.body?.message ?? ''}`);
      const cancelLead = await waitUntil(
        async () => (await leadsOf(p1.id)).find((l) => l.trigger === 'BOOKING_CANCELLED'),
        (l) => !!l,
      );
      cancelLead && leadIds.add(cancelLead.id);
      check('cancellation raises a BOOKING_CANCELLED lead with the reason', !!cancelLead && cancelLead.sourceBookingId === bookingId && !!cancelLead.failureReason?.includes('cheaper'), `${cancelLead?.trigger} ${cancelLead?.failureReason}`);
      check('the converted lead stays converted', (await prisma.crmLead.findUnique({ where: { id: nurseLead!.id } }))?.status === 'CONVERTED');

      // ── H. Lost, then back ─────────────────────────────────────────────
      console.log('\n=== H. Marked lost, then the patient tries again ===');
      if (cancelLead) {
        const lost = await call(`/crm/leads/${cancelLead.id}`, adminToken, { method: 'PATCH', body: JSON.stringify({ status: 'LOST', lostReason: 'Price too high' }) });
        const lostRow = await prisma.crmLead.findUnique({ where: { id: cancelLead.id } });
        check('lost with a reason frees the open slot', lost.status === 200 && lostRow?.status === 'LOST' && lostRow.openKey === null && !!lostRow.closedAt, `HTTP ${lost.status}`);
        const s4 = session('nurse3');
        await step({ sessionKey: s4, serviceType: 'NURSE_VISIT', step: 'Visit address', stepIndex: 3, stepCount: 5 });
        await prisma.checkoutIntent.update({ where: { userId_sessionKey: { userId: p1.id, sessionKey: s4 } }, data: { lastSeenAt: new Date(Date.now() - 40 * 60_000) } });
        await run();
        const reopened = await prisma.crmLead.findUnique({ where: { id: cancelLead.id } });
        const openNurse = await prisma.crmLead.count({ where: { userId: p1.id, serviceType: 'NURSE_VISIT', status: { in: ['NEW', 'CONTACTED', 'INTERESTED'] } } });
        check('coming back within the window reopens the lost lead', reopened?.status === 'NEW' && reopened.openKey === `${p1.id}:NURSE_VISIT` && openNurse === 1 && reopened.lostReason === null, `${reopened?.status} open=${openNurse}`);

        // ── I. SLA ───────────────────────────────────────────────────────
        console.log('\n=== I. Nobody calls in time ===');
        await prisma.crmLead.update({ where: { id: cancelLead.id }, data: { firstContactDueAt: new Date(Date.now() - 60_000), firstContactedAt: null, slaNotifiedAt: null } });
        await run();
        const late = await prisma.crmLead.findUnique({ where: { id: cancelLead.id } });
        const slaNote = await waitUntil(() => prisma.adminNotification.findFirst({ where: { eventKey: 'lead.sla_breached', entityId: cancelLead.id } }), (n) => !!n);
        check('SLA breach is flagged once and notified', !!late?.slaNotifiedAt && !!slaNote, slaNote?.message ?? 'none');
        const overdue = await call('/crm/leads?scope=all&tab=overdue', adminToken);
        check('lead shows under Overdue', overdue.body?.data?.items?.some((i: any) => i.id === cancelLead.id && i.slaBreached));
      }
    }

    // ── J. Signup, never booked ──────────────────────────────────────────
    console.log('\n=== J. Signed up, never booked ===');
    await run();
    const signupLead = (await leadsOf(p2.id))[0];
    signupLead && leadIds.add(signupLead.id);
    check('SIGNUP_NO_BOOKING lead after 24h', signupLead?.trigger === 'SIGNUP_NO_BOOKING' && signupLead.serviceType === null && signupLead.temperature === 'COLD', `${signupLead?.trigger} ${signupLead?.temperature}`);
    const p2Token = await login(p2Phone);
    const s5 = session('lab');
    await call('/crm/checkout-intents', p2Token, { method: 'POST', body: JSON.stringify({ sessionKey: s5, serviceType: 'LAB_TEST', serviceLabel: 'Full Body Checkup', step: 'Select slot', stepIndex: 3, stepCount: 4, amount: 1499 }) });
    await prisma.checkoutIntent.update({ where: { userId_sessionKey: { userId: p2.id, sessionKey: s5 } }, data: { lastSeenAt: new Date(Date.now() - 40 * 60_000) } });
    await run();
    const p2Leads = await leadsOf(p2.id);
    check('their later abandoned checkout upgrades the same lead', p2Leads.length === 1 && p2Leads[0].trigger === 'CHECKOUT_ABANDONED' && p2Leads[0].serviceType === 'LAB_TEST' && p2Leads[0].openKey === `${p2.id}:LAB_TEST`, `${p2Leads.length} leads, ${p2Leads[0]?.trigger} ${p2Leads[0]?.serviceType}`);

    // ── K. Dashboard, export, settings, legacy, notification detail ──────
    console.log('\n=== K. Reporting and the rest ===');
    const dash = await call('/crm/leads/dashboard?days=1', adminToken);
    const k = dash.body?.data;
    check('dashboard answers with KPIs, funnel, triggers, trend, drop-off', dash.status === 200 && k.kpis.captured >= 4 && k.byTrigger.length >= 2 && Array.isArray(k.trend) && k.trend.length >= 1 && Array.isArray(k.dropOff) && typeof k.checkout.started === 'number', `byTrigger ${JSON.stringify(k?.byTrigger?.map((t: any) => t.trigger))} captured ${k?.kpis?.captured}, converted ${k?.kpis?.converted}, recovered ₹${k?.kpis?.recoveredValue}`);
    check('dashboard counts the recovered booking value', k?.kpis?.recoveredValue >= 1200 && k?.kpis?.convertedInPeriod >= 1);

    const csv = await call(`/crm/leads/export?scope=all&tab=all&search=${p1Phone}`, adminToken);
    check('CSV export has the header and the leads', csv.status === 200 && typeof csv.body === 'string' && csv.body.includes('Lead ID') && csv.body.includes(p1Phone), `HTTP ${csv.status}`);

    const getS = await call('/crm/leads/settings', agentToken);
    check('agents can read settings (for SLA display)', getS.status === 200 && typeof getS.body.data.settings.firstContactMinutes === 'number');
    const badS = await call('/crm/leads/settings', adminToken, { method: 'PATCH', body: JSON.stringify({ abandonAfterMinutes: 1 }) });
    check('out-of-range setting is refused', badS.status === 400, `HTTP ${badS.status}`);

    const legacy = await call('/crm', adminToken);
    const legacyStats = await call('/crm/stats', adminToken);
    check('original CRM endpoints still answer', legacy.status === 200 && legacyStats.status === 200, `${legacy.status}/${legacyStats.status}`);

    if (capturedNote) {
      const nd = await call(`/admin/notifications/${capturedNote.id}`, adminToken);
      check('notification detail resolves the lead', nd.status === 200 && nd.body?.data?.related?.lead?.id === nurseLead?.id, `HTTP ${nd.status}`);
    }
  } catch (err) {
    check('run completed without throwing', false, (err as Error).stack ?? String(err));
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const allLeads = await prisma.crmLead.findMany({ where: { userId: { in: [p1.id, p2.id] } }, select: { id: true } });
      allLeads.forEach((l) => leadIds.add(l.id));
      const bookings = await prisma.serviceBooking.findMany({ where: { patientId: p1.patientProfile!.id }, select: { id: true } });
      const bookingIds = bookings.map((b) => b.id);
      await prisma.adminNotification.deleteMany({ where: { OR: [{ entityId: { in: [...leadIds, ...bookingIds] } }, { dedupeKey: { contains: stamp } }] } });
      await prisma.crmLead.deleteMany({ where: { id: { in: [...leadIds] } } });
      await prisma.walletTransaction.deleteMany({ where: { bookingId: { in: bookingIds } } }).catch(() => undefined);
      await prisma.serviceBooking.deleteMany({ where: { id: { in: bookingIds } } });
      await prisma.notification.deleteMany({ where: { userId: { in: [p1.id, p2.id, agent.id] } } });
      await prisma.user.deleteMany({ where: { id: { in: [p1.id, p2.id, agent.id] } } });
      if (originalSettings) {
        const { id, updatedAt, ...rest } = originalSettings;
        await prisma.leadSettings.update({ where: { id }, data: rest });
      }
      const leftovers = await prisma.crmLead.count({ where: { id: { in: [...leadIds] } } });
      console.log(`  removed ${leadIds.size} leads, ${bookingIds.length} bookings, 3 users; leftovers ${leftovers}`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();
