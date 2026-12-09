/**
 * End-to-end check of the referral admin desk, through the API.
 *
 * The programme pays real money out of the patient wallet on every signup, so
 * what is checked here is that the desk reports that money truthfully and can
 * actually change it:
 *
 *  - the admin routes are admin-only, and a patient is refused;
 *  - the overview counts referred signups, tells converted apart from merely
 *    joined, and adds up what has been paid;
 *  - the referral list names both sides, and marks a referee who has booked;
 *  - what a referral pays is a setting: changing it changes the next signup's
 *    wallet credit and points, not just a number on a screen;
 *  - a nonsense figure is refused before it is stored;
 *  - stopping a code stops new signups using it, and does not claw back the
 *    rewards already given;
 *  - a usage limit cannot be dropped below the use a code has already had;
 *  - pausing the programme refuses codes outright.
 *
 * Everything it creates is deleted again, even when a check fails, and the
 * settings are put back exactly as they were found.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, Role } from '@prisma/client';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const PASSWORD = 'Test@1234';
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
const rand = () => String(Date.now()).slice(-8);
const msg = (r: { body: any }) => r.body?.message ?? '';

(async () => {
  await prisma.$queryRaw`SELECT 1`;
  const stamp = rand();
  const hash = await bcrypt.hash(PASSWORD, 10);
  const adminToken = await login('admin@docnity.com', 'admin123');

  // Put back whatever the business is actually running, whatever happens here.
  const before = (await call('/referrals/admin/settings', adminToken)).body?.data?.settings;
  if (!before) throw new Error('Could not read the current referral settings.');

  // Book inside an area the platform actually serves, or the booking is refused
  // for a reason that has nothing to do with referrals.
  const area = await prisma.location.findFirst({
    where: { isActive: true },
    select: { name: true, centerLat: true, centerLng: true },
  });
  if (!area) throw new Error('No active serviced area to book in.');

  const referrer = await prisma.user.create({
    data: { name: 'E2E Referrer', phone: `70${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
    include: { patientProfile: true },
  });
  const joiner = await prisma.user.create({
    data: { name: 'E2E Joiner', phone: `71${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
    include: { patientProfile: true },
  });
  const second = await prisma.user.create({
    data: { name: 'E2E Second Joiner', phone: `72${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
    include: { patientProfile: true },
  });
  const ids = [referrer.id, joiner.id, second.id];

  try {
    const referrerToken = await login(referrer.phone);
    const joinerToken = await login(joiner.phone);
    const secondToken = await login(second.phone);

    // ── A. The desk is the admin's ─────────────────────────────────────────
    console.log('\n=== A. Who may open the desk ===');
    for (const path of ['/referrals/admin/overview', '/referrals/admin/referrals', '/referrals/admin/codes', '/referrals/admin/settings']) {
      const patientTry = await call(path, joinerToken);
      check(`a patient is refused ${path}`, patientTry.status === 403, `HTTP ${patientTry.status}`);
    }
    const anon = await call('/referrals/admin/overview', null);
    check('and so is a caller with no token', anon.status === 401, `HTTP ${anon.status}`);

    // ── B. Settings decide what a referral pays ────────────────────────────
    console.log('\n=== B. What a referral pays is a setting ===');
    const silly = await call('/referrals/admin/settings', adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ referrerAmount: 250000 }),
    });
    check('a payout of ₹2,50,000 a referral is refused', silly.status === 400, `HTTP ${silly.status} ${msg(silly)}`);

    const negative = await call('/referrals/admin/settings', adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ refereeAmount: -10 }),
    });
    check('and so is a negative one', negative.status === 400, `HTTP ${negative.status} ${msg(negative)}`);

    const zeroUses = await call('/referrals/admin/settings', adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ maxUsages: 0 }),
    });
    check('a code that may never be used is refused', zeroUses.status === 400, `HTTP ${zeroUses.status} ${msg(zeroUses)}`);

    const stillOld = (await call('/referrals/admin/settings', adminToken)).body?.data?.settings;
    check(
      'nothing was written while those were refused',
      stillOld?.referrerAmount === before.referrerAmount && stillOld?.maxUsages === before.maxUsages,
      JSON.stringify(stillOld),
    );

    const saved = await call('/referrals/admin/settings', adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ referrerAmount: 137, refereeAmount: 73, referrerPoints: 11, refereePoints: 7, maxUsages: 3, enabled: true }),
    });
    check(
      'the desk saves new figures',
      saved.status === 200 && saved.body?.data?.settings?.referrerAmount === 137 && saved.body?.data?.settings?.maxUsages === 3,
      `HTTP ${saved.status} ${JSON.stringify(saved.body?.data?.settings)}`,
    );

    // ── C. And the next signup is paid those figures ───────────────────────
    console.log('\n=== C. The next signup is paid what was configured ===');
    const codeRes = await call('/referrals/my-code', referrerToken);
    const code = codeRes.body?.data?.referralCode?.code ?? codeRes.body?.data?.code;
    check('the referrer gets a code', codeRes.status === 200 && !!code, `HTTP ${codeRes.status} ${code}`);

    const fresh = await prisma.referralCode.findUnique({ where: { code } });
    check('a new code carries the configured usage limit', fresh?.maxUsages === 3, `maxUsages ${fresh?.maxUsages}`);

    const applied = await call('/referrals/apply', joinerToken, { method: 'POST', body: JSON.stringify({ code }) });
    check(
      'applying it pays the joiner the configured amount and points',
      applied.status === 200 && applied.body?.data?.walletCredited === 73 && applied.body?.data?.pointsEarned === 7,
      `HTTP ${applied.status} ${JSON.stringify(applied.body?.data)}`,
    );

    const joinerWallet = await prisma.patientWalletTransaction.findFirst({
      where: { type: 'REFERRAL_REWARD', wallet: { userId: joiner.id } },
    });
    const referrerWallet = await prisma.patientWalletTransaction.findFirst({
      where: { type: 'REFERRAL_REWARD', wallet: { userId: referrer.id } },
    });
    check(
      'both wallets are credited the configured amounts, not the old hardcoded ones',
      Number(joinerWallet?.amount ?? 0) === 73 && Number(referrerWallet?.amount ?? 0) === 137,
      `joiner ₹${joinerWallet?.amount}, referrer ₹${referrerWallet?.amount}`,
    );

    const joinerRow = await prisma.user.findUnique({ where: { id: joiner.id }, select: { referralPoints: true, referredBy: true } });
    const referrerRow = await prisma.user.findUnique({ where: { id: referrer.id }, select: { referralPoints: true } });
    check(
      'and the points follow the same settings',
      joinerRow?.referralPoints === 7 && referrerRow?.referralPoints === 11,
      `joiner ${joinerRow?.referralPoints} pts, referrer ${referrerRow?.referralPoints} pts`,
    );

    // ── D. The desk reports it ─────────────────────────────────────────────
    console.log('\n=== D. What the desk reports ===');
    const overview = (await call('/referrals/admin/overview?days=30', adminToken)).body?.data?.overview;
    check(
      'the overview counts this signup and the money it cost',
      overview?.referrals?.total >= 1 && overview?.referrals?.inPeriod >= 1 && Number(overview?.rewards?.amountPaid) >= 210,
      `${overview?.referrals?.total} referrals, ₹${overview?.rewards?.amountPaid} paid`,
    );
    check(
      'and names the referrer among the top',
      (overview?.topReferrers ?? []).some((r: any) => r.userId === referrer.id && r.signups === 1),
      (overview?.topReferrers ?? []).map((r: any) => `${r.name}:${r.signups}`).join(', '),
    );

    const listed = await call(`/referrals/admin/referrals?search=${encodeURIComponent(joiner.phone)}`, adminToken);
    const row = (listed.body?.data?.items ?? [])[0];
    check(
      'the referral list names both sides and the reward paid',
      listed.status === 200 && row?.referee?.id === joiner.id && row?.referrer?.id === referrer.id && row.rewardPaid === 73,
      `HTTP ${listed.status} ${JSON.stringify({ referee: row?.referee?.name, referrer: row?.referrer?.name, paid: row?.rewardPaid })}`,
    );
    check('a referee who has never booked is not counted as converted', row?.converted === false, `converted=${row?.converted}`);

    const notConverted = await call(`/referrals/admin/referrals?converted=YES&search=${encodeURIComponent(joiner.phone)}`, adminToken);
    check(
      'and is filtered out of the converted view',
      (notConverted.body?.data?.items ?? []).length === 0,
      `${(notConverted.body?.data?.items ?? []).length} row(s)`,
    );

    // A booking is what conversion means, so make one and look again.
    const booked = await call('/bookings', joinerToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceType: 'LAB_TEST',
        scheduledAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        startLocationLat: Number(area.centerLat),
        startLocationLng: Number(area.centerLng),
        amount: 1499,
        paymentMethod: 'COD',
        notes: JSON.stringify({ __docnity__: 1, serviceName: 'Complete Blood Count', patientName: 'E2E Joiner' }),
      }),
    });
    check('the referred patient books something', booked.status === 201, `HTTP ${booked.status} ${msg(booked)}`);

    const afterBooking = await call(`/referrals/admin/referrals?search=${encodeURIComponent(joiner.phone)}`, adminToken);
    const converted = (afterBooking.body?.data?.items ?? [])[0];
    check(
      'and is now reported as converted, with the booking value',
      converted?.converted === true && converted?.bookings === 1 && Number(converted?.bookingValue) === 1499,
      JSON.stringify({ converted: converted?.converted, bookings: converted?.bookings, value: converted?.bookingValue }),
    );

    const referrerDetail = await call(`/referrals/admin/referrers/${referrer.id}`, adminToken);
    check(
      'opening the referrer shows who they brought in and what they earned',
      referrerDetail.status === 200 &&
        (referrerDetail.body?.data?.invited ?? []).some((i: any) => i.id === joiner.id) &&
        Number(referrerDetail.body?.data?.earned) === 137,
      `HTTP ${referrerDetail.status} invited ${(referrerDetail.body?.data?.invited ?? []).length}, earned ₹${referrerDetail.body?.data?.earned}`,
    );

    // ── E. Stopping a code ─────────────────────────────────────────────────
    console.log('\n=== E. Stopping a code ===');
    const codes = (await call(`/referrals/admin/codes?search=${code}`, adminToken)).body?.data?.codes ?? [];
    const codeRow = codes.find((c: any) => c.code === code);
    check(
      'the code list shows its owner and its use',
      !!codeRow && codeRow.owner?.id === referrer.id && codeRow.usageCount === 1,
      JSON.stringify({ owner: codeRow?.owner?.name, used: codeRow?.usageCount, max: codeRow?.maxUsages }),
    );

    const tooLow = await call(`/referrals/admin/codes/${codeRow.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ maxUsages: 0 }),
    });
    check('the limit cannot be set below one', tooLow.status === 400, `HTTP ${tooLow.status} ${msg(tooLow)}`);

    const stopped = await call(`/referrals/admin/codes/${codeRow.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ isActive: false }),
    });
    check('the admin can stop it', stopped.status === 200 && stopped.body?.data?.code?.isActive === false, `HTTP ${stopped.status}`);

    const refused = await call('/referrals/apply', secondToken, { method: 'POST', body: JSON.stringify({ code }) });
    check('nobody new can sign up with it', refused.status === 400, `HTTP ${refused.status} ${msg(refused)}`);

    const stillPaid = await prisma.patientWalletTransaction.findFirst({
      where: { type: 'REFERRAL_REWARD', wallet: { userId: joiner.id } },
    });
    check(
      'and the reward already given is untouched',
      Number(stillPaid?.amount ?? 0) === 73,
      `₹${stillPaid?.amount}`,
    );

    await call(`/referrals/admin/codes/${codeRow.id}`, adminToken, { method: 'PATCH', body: JSON.stringify({ isActive: true }) });

    // ── F. Pausing the programme ───────────────────────────────────────────
    console.log('\n=== F. Pausing the programme ===');
    await call('/referrals/admin/settings', adminToken, { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
    const whilePaused = await call('/referrals/apply', secondToken, { method: 'POST', body: JSON.stringify({ code }) });
    check(
      'a code is refused while the programme is paused',
      whilePaused.status === 400 && /not running/i.test(msg(whilePaused)),
      `HTTP ${whilePaused.status} ${msg(whilePaused)}`,
    );

    await call('/referrals/admin/settings', adminToken, { method: 'PATCH', body: JSON.stringify({ enabled: true }) });
    const resumed = await call('/referrals/apply', secondToken, { method: 'POST', body: JSON.stringify({ code }) });
    check(
      'and works again once it is restarted',
      resumed.status === 200 && resumed.body?.data?.walletCredited === 73,
      `HTTP ${resumed.status} ${JSON.stringify(resumed.body?.data)}`,
    );

    const usedTwice = await prisma.referralCode.findUnique({ where: { code } });
    const cannotLower = await call(`/referrals/admin/codes/${codeRow.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ maxUsages: 1 }),
    });
    check(
      'a limit below the use a code has already had is refused',
      usedTwice?.usageCount === 2 && cannotLower.status === 400,
      `used ${usedTwice?.usageCount}, HTTP ${cannotLower.status} ${msg(cannotLower)}`,
    );
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const patientIds = [referrer.patientProfile!.id, joiner.patientProfile!.id, second.patientProfile!.id];
      const bookings = await prisma.serviceBooking.findMany({ where: { patientId: { in: patientIds } }, select: { id: true } });
      const bookingIds = bookings.map((b) => b.id);
      await prisma.attendanceSession.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } }).catch(() => undefined);
      await prisma.serviceBooking.deleteMany({ where: { id: { in: bookingIds } } });
      await prisma.adminNotification.deleteMany({ where: { entityId: { in: bookingIds } } }).catch(() => undefined);
      await prisma.referralReward.deleteMany({ where: { userId: { in: ids } } });
      await prisma.referralCode.deleteMany({ where: { userId: { in: ids } } });
      const wallets = await prisma.patientWallet.findMany({ where: { userId: { in: ids } }, select: { id: true } });
      await prisma.patientWalletTransaction.deleteMany({ where: { walletId: { in: wallets.map((w) => w.id) } } });
      await prisma.patientWallet.deleteMany({ where: { id: { in: wallets.map((w) => w.id) } } });
      await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
      await prisma.checkoutIntent.deleteMany({ where: { userId: { in: ids } } }).catch(() => undefined);
      await prisma.crmLead.deleteMany({ where: { userId: { in: ids } } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { id: { in: ids } } });

      // The business's own figures go back exactly as they were found.
      const restored = await call('/referrals/admin/settings', adminToken, { method: 'PATCH', body: JSON.stringify(before) });
      const now = restored.body?.data?.settings;
      const same = JSON.stringify(now) === JSON.stringify(before);
      console.log(`  removed ${bookingIds.length} booking(s) and 3 users; settings ${same ? 'restored' : 'NOT restored'}`);
      if (!same) problems.push('settings were not restored');
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
  }

  console.log(`\n${problems.length === 0 ? 'All checks passed.' : `${problems.length} problem(s): ${problems.join('; ')}`}`);
  process.exit(problems.length === 0 ? 0 : 1);
})();
