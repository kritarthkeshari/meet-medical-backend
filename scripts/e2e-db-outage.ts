/* Exercises database-outage reporting end to end: live alert, restored record, blip de-duplication, readable summaries. Cleans up after itself. */
import http from 'http';
import { io as connect } from 'socket.io-client';
import { PrismaClient, Prisma } from '@prisma/client';
import prisma from '../src/utils/prisma';
import { initializeSocket } from '../src/config/socket';
import { socketAuthMiddleware } from '../src/middleware/socket.middleware';
import { initializeAdminNotificationGateway } from '../src/modules/admin-notifications/admin-notifications.gateway';
import { onSystemError, isDatabaseUnreachable, summariseError } from '../src/modules/admin-notifications/admin-notifications.hooks';
import { AuthService } from '../src/modules/auth/auth.service';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra !== undefined ? `  -> ${JSON.stringify(extra)}` : ''}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const started = new Date();

  // 1. A genuine "can't reach" error, from a client pointed at a closed port.
  const dead = new PrismaClient({ datasources: { db: { url: 'postgresql://u:p@127.0.0.1:1/none?connect_timeout=3' } } });
  let realError: unknown;
  try {
    await dead.$queryRaw`SELECT 1`;
  } catch (e) {
    realError = e;
  }
  await dead.$disconnect().catch(() => undefined);
  check('real unreachable error is classified', isDatabaseUnreachable(realError), (realError as any)?.constructor?.name);
  check('ordinary error is not classified as outage', !isDatabaseUnreachable(new Error('Cannot read properties of undefined')));
  check('P2002 is not an outage', !isDatabaseUnreachable(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' })));

  const reported =
    "\nInvalid `prisma.adminNotification.count()` invocation in\nD:\\docnityBE\\src\\modules\\admin-notifications\\admin-notifications.service.ts:361:30\n\n  358 prisma.adminNotification.count({ where }),\n  359 prisma.adminNotification.count({ where: scope }),\n→ 361 prisma.adminNotification.count(\nCan't reach database server at `187.127.157.13:6433`\n\nPlease make sure your database server is running at `187.127.157.13:6433`.";
  const summary = summariseError(reported);
  check(
    'summary keeps the reason and drops invocation, path and source lines',
    !/prisma\.|docnityBE|358|361/.test(summary) && summary.startsWith("Can't reach database server"),
    summary,
  );
  check('the reported message is classified as outage', isDatabaseUnreachable({ message: reported }));

  // 2. Socket server + a signed-in admin listening, as in production.
  const server = http.createServer();
  const io = initializeSocket(server);
  io.use(socketAuthMiddleware);
  initializeAdminNotificationGateway(io);
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as any).port;

  const login: any = await AuthService.login('admin@docnity.com', 'admin123');
  const client = connect(`http://localhost:${port}`, { auth: { token: `Bearer ${login.token}` }, transports: ['websocket'] });
  const received: any[] = [];
  client.on('admin:notification', (n) => received.push(n));
  await new Promise<void>((r) => client.on('connect', () => r()));
  await sleep(300);

  // 3. Database "down": every query the notifier makes fails like an outage.
  let down = true;
  prisma.$use(async (params, next) => {
    if (down) throw new Prisma.PrismaClientKnownRequestError("Can't reach database server at `x:1`", { code: 'P1001', clientVersion: 'x' });
    return next(params);
  });

  onSystemError({ method: 'GET', path: '/api/v1/admin/notifications', message: reported, status: 500, error: realError });
  onSystemError({ method: 'GET', path: '/api/v1/bookings/0f8fad5b-d9cb-469f-a165-70867728950e', message: reported, status: 500, error: realError });
  onSystemError({ method: 'POST', path: '/api/v1/bookings', message: reported, status: 500, error: realError });
  await sleep(1500);

  check('exactly one live alert during the outage', received.length === 1, received.map((r) => r.id));
  const live = received[0];
  check(
    'live alert is marked live and critical',
    !!live && live.id.startsWith('live:') && live.priority === 'CRITICAL' && live.data?.live === true,
    live && { id: live.id, priority: live.priority },
  );
  check('live alert message is clean', !!live && !/prisma\.|docnityBE|invocation/.test(live.message), live?.message);

  // 4. Database back: the retry records the outage with its duration and count.
  down = false;
  console.log('… waiting for the 30s retry');
  await sleep(33_000);

  const restored = await prisma.adminNotification.findFirst({
    where: { eventKey: 'system.error', createdAt: { gte: started }, title: 'Database connection restored' },
  });
  check('restored notification stored', !!restored, restored?.message);
  check(
    'restored is HIGH and counts 3 failed requests',
    restored?.priority === 'HIGH' && (restored?.data as any)?.failures === 3,
    restored && { p: restored.priority, d: restored.data },
  );
  check('restored notification pushed live with a real id', received.some((r) => r.id === restored?.id));

  // 5. A blip while the database answers: stored straight away, once per window.
  onSystemError({ method: 'GET', path: '/api/v1/leads', message: reported, status: 500, error: realError });
  await sleep(2500);
  onSystemError({ method: 'GET', path: '/api/v1/leads', message: reported, status: 500, error: realError });
  await sleep(2500);
  const blips = await prisma.adminNotification.findMany({
    where: { eventKey: 'system.error', createdAt: { gte: started }, title: 'Database unreachable' },
  });
  check('blip stored once (not per request)', blips.length === 1, blips.map((b) => b.message));

  // 6. A non-outage server error keeps its own alert, with a readable message.
  const marker = `Unique failure ${Date.now()}`;
  onSystemError({
    method: 'PATCH',
    path: '/api/v1/admin/bookings/0f8fad5b-d9cb-469f-a165-70867728950e/status',
    message: `\nInvalid \`prisma.serviceBooking.update()\` invocation in\nD:\\docnityBE\\src\\x.ts:10:5\n\n  9 foo\n→ 10 bar\n${marker}`,
    status: 500,
  });
  await sleep(2500);
  const generic = await prisma.adminNotification.findFirst({
    where: { eventKey: 'system.error', createdAt: { gte: started }, title: 'System Error' },
  });
  check('generic error message is summarised', !!generic && generic.message.endsWith(marker) && !/invocation|x\.ts/.test(generic.message), generic?.message);
  check('generic route has ids collapsed', !!generic && generic.message.includes('/bookings/:id/status'));
  check(
    'no stored row contains the Prisma invocation text',
    (await prisma.adminNotification.count({ where: { createdAt: { gte: started }, message: { contains: 'invocation' } } })) === 0,
  );

  // Clean up.
  const ids = (
    await prisma.adminNotification.findMany({ where: { eventKey: 'system.error', createdAt: { gte: started } }, select: { id: true } })
  ).map((r) => r.id);
  await prisma.notificationDelivery.deleteMany({ where: { notificationId: { in: ids } } });
  await prisma.adminNotificationState.deleteMany({ where: { notificationId: { in: ids } } });
  await prisma.adminNotification.deleteMany({ where: { id: { in: ids } } });
  console.log(`cleaned ${ids.length} test notifications`);

  client.close();
  io.close();
  server.close();
  await prisma.$disconnect();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
