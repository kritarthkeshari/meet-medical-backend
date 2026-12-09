/* "Where is Provider", end to end against the running API: a real provider socket goes online and streams GPS, an admin watching the map receives it live (throttled), the REST rows/detail/trail agree, non-admins cannot watch or spoof, and going offline is noticed. Restores the provider it used. */
import jwt from 'jsonwebtoken';
import { io as connect, Socket } from 'socket.io-client';
import { PrismaClient } from '@prisma/client';
import config from '../src/config';
import { AuthService } from '../src/modules/auth/auth.service';

const API = process.env.API_URL ?? 'http://localhost:5000';
const prisma = new PrismaClient();
let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra !== undefined ? `  -> ${JSON.stringify(extra)}` : ''}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokenFor = (u: { id: string; phone: string; role: string }) =>
  jwt.sign({ userId: u.id, phone: u.phone, role: u.role }, config.JWT_SECRET, { expiresIn: '10m' });

function open(token: string) {
  const socket: Socket = connect(API, { auth: { token: `Bearer ${token}` }, transports: ['websocket'], forceNew: true });
  const events: { name: string; data: any; at: number }[] = [];
  socket.onAny((name, data) => events.push({ name, data, at: Date.now() }));
  const ready = new Promise<void>((resolve, reject) => {
    socket.on('connect', () => resolve());
    socket.on('connect_error', reject);
  });
  return { socket, events, ready };
}

(async () => {
  // A verified provider with no active job, so going online touches nothing live.
  const candidates = await prisma.staffProfile.findMany({
    where: { verificationStatus: 'APPROVED', user: { status: 'ACTIVE' } },
    select: { id: true, userId: true, isOnline: true, latitude: true, longitude: true, lastLocationAt: true, user: { select: { id: true, phone: true, role: true, name: true } } },
    take: 20,
  });
  let staff: (typeof candidates)[number] | undefined;
  for (const c of candidates) {
    const busy = await prisma.serviceBooking.count({ where: { staffId: c.id, status: { in: ['ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] } } });
    if (!busy && !c.isOnline) {
      staff = c;
      break;
    }
  }
  if (!staff) throw new Error('No idle, offline, approved provider to test with.');
  const original = { isOnline: staff.isOnline, latitude: staff.latitude, longitude: staff.longitude, lastLocationAt: staff.lastLocationAt };
  console.log(`Using provider ${staff.user.name} (${staff.userId})`);

  const adminLogin: any = await AuthService.login('admin@docnity.com', 'admin123');
  const adminHeaders = { authorization: `Bearer ${adminLogin.token}` };
  const patient = await prisma.user.findUnique({ where: { phone: '9000000001' }, select: { id: true, phone: true, role: true } });

  try {
    // 1. The admin opens the map.
    const admin = open(adminLogin.token);
    await admin.ready;
    admin.socket.emit('admin:providers:watch');
    await sleep(500);
    check('admin can watch', admin.events.some((e) => e.name === 'admin:providers:watching'));

    // 2. A patient cannot, by either door.
    const intruder = open(tokenFor(patient!));
    await intruder.ready;
    intruder.socket.emit('admin:providers:watch');
    intruder.socket.emit('join_room', 'provider-map:admins');
    await sleep(500);
    check('a patient is refused', intruder.events.some((e) => e.name === 'admin:providers:error'));

    const before = await (await fetch(`${API}/api/v1/admin/provider-map/snapshot`, { headers: adminHeaders })).json();
    check('snapshot loads', Array.isArray(before.data?.providers), before.status);
    const patientSnapshot = await fetch(`${API}/api/v1/admin/provider-map/snapshot`, { headers: { authorization: `Bearer ${tokenFor(patient!)}` } });
    check('snapshot is admin only', patientSnapshot.status === 403, patientSnapshot.status);

    // 3. The provider goes online.
    const provider = open(tokenFor(staff.user));
    await provider.ready;
    const start = { lat: 19.1197, lng: 72.8468 };
    provider.socket.emit('staff:go_online', start);
    await sleep(3500);
    const changed = admin.events.find((e) => e.name === 'admin:provider:changed' && e.data.userIds.includes(staff!.userId));
    check('the map is told the provider changed', !!changed);

    const rows = await (await fetch(`${API}/api/v1/admin/provider-map/providers?ids=${staff.userId}`, { headers: adminHeaders })).json();
    const row = rows.data?.[0];
    check('their row is online with a position', row?.isOnline === true && Math.abs(row?.location?.lat - start.lat) < 1e-6, row && { isOnline: row.isOnline, location: row.location });

    // 4. Streaming: five fixes in quick succession arrive throttled, latest wins.
    const t0 = Date.now();
    for (let i = 1; i <= 5; i++) {
      provider.socket.emit('staff:location_update', { lat: start.lat + i * 0.0004, lng: start.lng + i * 0.0004, heading: 45, speed: 22, accuracy: 6, timestamp: Date.now() });
      await sleep(120);
    }
    await sleep(2200);
    const moves = admin.events.filter((e) => e.name === 'admin:provider:location' && e.data.userId === staff!.userId && e.at >= t0);
    const lastMove = moves[moves.length - 1]?.data;
    check('positions stream live to the admin', moves.length >= 1, moves.length);
    check('throttled to about one a second', moves.length <= 3, moves.length);
    check('the latest position wins', !!lastMove && Math.abs(lastMove.lat - (start.lat + 5 * 0.0004)) < 1e-6 && lastMove.speed === 22 && lastMove.heading === 45, lastMove);
    check('the patient received no positions', !intruder.events.some((e) => e.name === 'admin:provider:location'));

    // 5. Detail with a trail.
    const detail = await (await fetch(`${API}/api/v1/admin/provider-map/providers/${staff.userId}`, { headers: adminHeaders })).json();
    check('detail has the live position and a trail', detail.data?.trail?.length >= 2 && Math.abs(detail.data?.location?.lat - (start.lat + 5 * 0.0004)) < 1e-6, { trail: detail.data?.trail?.length });

    // 6. The legacy location event cannot move someone else.
    const beforeSpoof = await prisma.staffProfile.findUnique({ where: { userId: staff.userId }, select: { latitude: true } });
    intruder.socket.emit('update_location', { userId: staff.userId, lat: 1.2345, lng: 1.2345 });
    await sleep(800);
    const afterSpoof = await prisma.staffProfile.findUnique({ where: { userId: staff.userId }, select: { latitude: true } });
    check('a spoofed legacy update is ignored', afterSpoof?.latitude !== 1.2345 && afterSpoof?.latitude === beforeSpoof?.latitude, afterSpoof);

    const summary = await (await fetch(`${API}/api/v1/admin/provider-map/summary`, { headers: adminHeaders })).json();
    check('summary counts them as online and live', summary.data?.online >= 1 && summary.data?.live >= 1, summary.data);

    // 7. Offline.
    admin.events.length = 0;
    provider.socket.emit('staff:go_offline');
    await sleep(3500);
    check('going offline is noticed', admin.events.some((e) => e.name === 'admin:provider:changed' && e.data.userIds.includes(staff!.userId)));
    const offRows = await (await fetch(`${API}/api/v1/admin/provider-map/providers?ids=${staff.userId}`, { headers: adminHeaders })).json();
    check('their row is offline, last position kept', offRows.data?.[0]?.isOnline === false && !!offRows.data?.[0]?.location, offRows.data?.[0] && { isOnline: offRows.data[0].isOnline });

    const bad = await fetch(`${API}/api/v1/admin/provider-map/providers?ids=not-a-uuid`, { headers: adminHeaders });
    check('bad ids are rejected', bad.status === 400, bad.status);

    provider.socket.close();
    intruder.socket.close();
    admin.socket.close();
  } finally {
    // The hub flushes every 30s; wait past one so its write does not land after the restore.
    await sleep(31_000);
    await prisma.staffProfile.update({ where: { userId: staff.userId }, data: original });
    console.log('restored the provider');
    await prisma.$disconnect();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})().catch(async (e) => {
  console.error(e);
  process.exit(1);
});
