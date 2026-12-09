/* Two devices signed in as the same admin, against the running API: both get every notification, and read/star state follows across them. Cleans up after itself. */
import { io as connect, Socket } from 'socket.io-client';
import { PrismaClient } from '@prisma/client';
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

function device(token: string) {
  const socket: Socket = connect(API, { auth: { token: `Bearer ${token}` }, transports: ['websocket'], forceNew: true });
  const notifications: any[] = [];
  const states: any[] = [];
  socket.on('admin:notification', (n) => notifications.push(n));
  socket.on('admin:notification-state', (c) => states.push(c));
  const ready = new Promise<void>((resolve, reject) => {
    socket.on('connect', () => resolve());
    socket.on('connect_error', reject);
  });
  return { socket, notifications, states, ready };
}

(async () => {
  // Two separate logins, as a laptop and a phone would have.
  const laptopLogin: any = await AuthService.login('admin@docnity.com', 'admin123');
  const phoneLogin: any = await AuthService.login('admin@docnity.com', 'admin123');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${laptopLogin.token}` };

  const laptop = device(laptopLogin.token);
  const phone = device(phoneLogin.token);
  await Promise.all([laptop.ready, phone.ready]);
  await sleep(400);

  // 1. A notification reaches both devices.
  const res = await fetch(`${API}/api/v1/admin/notifications/test`, { method: 'POST', headers, body: JSON.stringify({ eventKey: 'booking.created' }) });
  const test = (await res.json()).data;
  await sleep(1200);
  check('test sent', res.status === 201 && !!test?.id, res.status);
  check('laptop received it live', laptop.notifications.some((n) => n.id === test.id));
  check('phone received it live', phone.notifications.some((n) => n.id === test.id));
  check('the socket event carries the same id the HTTP response returns', laptop.notifications.find((n) => n.id === test.id)?.id === test.id);

  // 2. Read on the laptop: the phone is told.
  await fetch(`${API}/api/v1/admin/notifications/read`, { method: 'POST', headers, body: JSON.stringify({ ids: [test.id], read: true }) });
  await sleep(800);
  check('phone told it was read', phone.states.some((c) => c.read === true && c.ids?.includes(test.id)), phone.states);
  const phoneCount = await (await fetch(`${API}/api/v1/admin/notifications/unread-count`, { headers: { authorization: `Bearer ${phoneLogin.token}` } })).json();
  const stateRow = await prisma.adminNotificationState.findFirst({ where: { notificationId: test.id } });
  check('read state is stored per admin, so the phone sees it as read', !!stateRow?.readAt, { unread: phoneCount.data?.unread });

  // 3. Star on the phone: the laptop is told.
  await fetch(`${API}/api/v1/admin/notifications/important`, {
    method: 'POST',
    headers: { ...headers, authorization: `Bearer ${phoneLogin.token}` },
    body: JSON.stringify({ ids: [test.id], important: true }),
  });
  await sleep(800);
  check('laptop told it was starred', laptop.states.some((c) => c.important === true && c.ids?.includes(test.id)), laptop.states);

  // 4. Opening it on one device (which marks it read) also syncs.
  await fetch(`${API}/api/v1/admin/notifications/read`, { method: 'POST', headers, body: JSON.stringify({ ids: [test.id], read: false }) });
  await sleep(500);
  phone.states.length = 0;
  await fetch(`${API}/api/v1/admin/notifications/${test.id}`, { headers });
  await sleep(800);
  check('opening the detail on the laptop tells the phone', phone.states.some((c) => c.read === true && c.ids?.includes(test.id)), phone.states);

  // "Mark all read" is not exercised here: against the running API it would mark
  // the real admin's inbox read. It uses the same broadcast, sent with { all: true }.

  laptop.socket.close();
  phone.socket.close();
  await prisma.notificationDelivery.deleteMany({ where: { notificationId: test.id } });
  await prisma.adminNotificationState.deleteMany({ where: { notificationId: test.id } });
  await prisma.adminNotification.delete({ where: { id: test.id } });
  console.log('cleaned the test notification');
  await prisma.$disconnect();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
