/* Web push for admin notifications, end to end against a local stand-in push service: subscribe over the live API, a real notification is encrypted and POSTed with VAPID auth, dead subscriptions are removed, sign-out unsubscribes. Cleans up after itself. */
import https from 'https';
import fs from 'fs';
import path from 'path';
import type { IncomingHttpHeaders } from 'http';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { AuthService } from '../src/modules/auth/auth.service';
import { pushAdminNotification } from '../src/modules/admin-notifications/admin-push.service';

const API = process.env.API_URL ?? 'http://localhost:5000';
const prisma = new PrismaClient();
let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra !== undefined ? `  -> ${JSON.stringify(extra)}` : ''}`);
};
const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/// A browser-like subscription: a P-256 public key and a 16-byte auth secret.
function fakeBrowserKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { p256dh: b64url(ecdh.getPublicKey()), auth: b64url(crypto.randomBytes(16)) };
}

(async () => {
  // Stand-in push service: records what arrives, answers per path.
  const received: { path: string; headers: IncomingHttpHeaders; bytes: number }[] = [];
  // Push services are https and web-push only speaks https, so the stand-in is
  // too, with a throwaway self-signed certificate (PUSH_TLS_DIR) trusted for this run only.
  const tlsDir = process.env.PUSH_TLS_DIR!;
  const server = https.createServer({ key: fs.readFileSync(path.join(tlsDir, 'push-key.pem')), cert: fs.readFileSync(path.join(tlsDir, 'push-cert.pem')) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ path: req.url ?? '', headers: req.headers, bytes: Buffer.concat(chunks).length });
      res.statusCode = req.url?.startsWith('/gone') ? 410 : 201;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as any).port;
  const started = new Date();

  const login: any = await AuthService.login('admin@docnity.com', 'admin123');
  const adminId: string = login.user?.id;
  const auth = { authorization: `Bearer ${login.token}`, 'content-type': 'application/json' };

  // 1. Subscribe two "devices" through the real API: one healthy, one gone.
  const live = `https://localhost:${port}/live/${crypto.randomUUID()}`;
  const gone = `https://localhost:${port}/gone/${crypto.randomUUID()}`;
  for (const endpoint of [live, gone]) {
    const r = await fetch(`${API}/api/v1/admin/notifications/push/subscribe`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ endpoint, keys: fakeBrowserKeys(), userAgent: 'e2e' }),
    });
    check(`subscribe ${endpoint.includes('/gone/') ? 'gone' : 'live'} device`, r.status === 201, r.status);
  }
  const bad = await fetch(`${API}/api/v1/admin/notifications/push/subscribe`, { method: 'POST', headers: auth, body: JSON.stringify({ endpoint: 'not a url', keys: {} }) });
  check('malformed subscription rejected', bad.status === 400, bad.status);
  const noAuth = await fetch(`${API}/api/v1/admin/notifications/push/subscribe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: live, keys: fakeBrowserKeys() }) });
  check('subscribing needs a signed-in admin', noAuth.status === 401, noAuth.status);

  // 2. Push a real, stored notification.
  const notification = await prisma.adminNotification.create({
    data: { eventKey: 'system.test', category: 'SYSTEM', priority: 'CRITICAL', title: 'Push e2e', message: 'Checking web push', audience: ['ADMIN'] },
  });
  // Only this run's subscriptions are pushed to in this check.
  const others = await prisma.adminPushSubscription.findMany({ where: { userId: adminId, endpoint: { notIn: [live, gone] } } });
  await prisma.adminPushSubscription.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { userId: '00000000-0000-0000-0000-000000000000' } });

  await pushAdminNotification(notification, ['ADMIN']);

  const liveHit = received.find((r) => r.path.startsWith('/live/'));
  check('push service received the notification', !!liveHit);
  check('payload is encrypted (aes128gcm)', liveHit?.headers['content-encoding'] === 'aes128gcm' && (liveHit?.bytes ?? 0) > 100, liveHit && { enc: liveHit.headers['content-encoding'], bytes: liveHit.bytes });
  check('signed with VAPID', /^vapid t=.+, k=.+/.test(String(liveHit?.headers.authorization ?? '')));
  check('critical is sent urgent, with a TTL', liveHit?.headers.urgency === 'high' && Number(liveHit?.headers.ttl) === 3600, liveHit && { urgency: liveHit.headers.urgency, ttl: liveHit.headers.ttl });

  const goneRow = await prisma.adminPushSubscription.findUnique({ where: { endpoint: gone } });
  check('a 410 subscription is removed', goneRow === null);
  const liveRow = await prisma.adminPushSubscription.findUnique({ where: { endpoint: live } });
  check('a delivered subscription records its success', !!liveRow?.lastSuccessAt);
  const log = await prisma.notificationDelivery.findFirst({ where: { notificationId: notification.id, recipient: 'Web push' } });
  check('the attempt is in the delivery log', !!log && /sent to 1 of 2/.test(log.detail ?? ''), log?.detail);

  // 3. Sign-out on that device removes it.
  const un = await fetch(`${API}/api/v1/admin/notifications/push/unsubscribe`, { method: 'POST', headers: auth, body: JSON.stringify({ endpoint: live }) });
  check('unsubscribe removes the device', un.status === 200 && (await prisma.adminPushSubscription.count({ where: { endpoint: live } })) === 0);

  // Clean up.
  await prisma.adminPushSubscription.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { userId: adminId } });
  await prisma.adminPushSubscription.deleteMany({ where: { endpoint: { in: [live, gone] } } });
  await prisma.notificationDelivery.deleteMany({ where: { notificationId: notification.id } });
  await prisma.adminNotification.delete({ where: { id: notification.id } });
  server.close();
  await prisma.$disconnect();
  console.log(`\n${pass} passed, ${fail} failed  (started ${started.toISOString()})`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
