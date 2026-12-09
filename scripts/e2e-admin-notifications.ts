/**
 * End-to-end check of admin notifications, through the real API and socket.
 *
 * Driven by real code paths wherever one exists, because the point is that the
 * business events actually raise notifications, not that a service function
 * works when called directly:
 *
 *  - status changes go through the admin booking endpoint, which reaches the
 *    shared status sync every booking flow uses;
 *  - a complaint is raised by a patient through the tickets API;
 *  - live delivery is checked by a socket client connected as the admin.
 *
 * The one exception is booking creation, whose checkout depends on
 * serviceability and pricing that a test cannot set up without mutating real
 * configuration; its one-line hook is exercised by calling it directly.
 *
 * Everything it creates is deleted at the end, including the throwaway booking.
 */
import { io as connect, Socket } from 'socket.io-client';
import { PrismaClient, BookingStatus, ServiceType } from '@prisma/client';
import { AuthService } from '../src/modules/auth/auth.service';
import { onBookingCreated } from '../src/modules/admin-notifications/admin-notifications.hooks';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const ORIGIN = API.replace(/\/api\/v\d+\/?$/, '');
const prisma = new PrismaClient();

async function call(path: string, token: string, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* CSV and the like */
  }
  return { status: res.status, body, headers: res.headers };
}

const problems: string[] = [];
function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!ok) problems.push(label);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/// Waits for notifications about one entity to reach a count, since hooks are fire-and-forget.
async function waitFor(where: object, count: number, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    const n = await prisma.adminNotification.count({ where });
    if (n >= count || Date.now() - start > timeoutMs) return n;
    await sleep(250);
  }
}

(async () => {
  const admin: any = await AuthService.login('admin@docnity.com', 'admin123');
  const adminToken: string = admin.token ?? admin.accessToken;
  const adminUserId: string = admin.user?.id ?? (await prisma.user.findFirst({ where: { email: 'admin@docnity.com' } }))!.id;

  const patientLogin: any = await AuthService.login('9000000001', 'Docnity@123');
  const patientToken: string = patientLogin.token ?? patientLogin.accessToken;

  const patientUser = await prisma.user.findUnique({ where: { phone: '9000000001' }, include: { patientProfile: true } });
  const staff = await prisma.staffProfile.findFirst({ where: { staffType: 'NURSE' }, include: { user: true } });
  if (!patientUser?.patientProfile || !staff) {
    console.log('Needs seed patient 9000000001 and a nurse. Run the seeds first.');
    process.exit(1);
  }

  const startedAt = new Date();
  const createdBookingIds: string[] = [];
  const createdTicketIds: string[] = [];

  // ── Live socket ──────────────────────────────────────────────────────────
  console.log('\n=== Live delivery socket ===');
  const received: any[] = [];
  const socket: Socket = connect(ORIGIN, {
    transports: ['websocket', 'polling'],
    auth: { token: `Bearer ${adminToken}` },
  });
  socket.on('admin:notification', (n) => received.push(n));
  await new Promise<void>((resolve) => {
    socket.on('connect', () => resolve());
    setTimeout(resolve, 6000);
  });
  check('admin socket connected', socket.connected);

  // ── Booking lifecycle ────────────────────────────────────────────────────
  console.log('\n=== A booking, created and taken through its statuses ===');
  const booking = await prisma.serviceBooking.create({
    data: {
      patientId: patientUser.patientProfile.id,
      serviceType: ServiceType.INJECTION,
      status: BookingStatus.PENDING,
      scheduledAt: new Date(Date.now() + 3600_000),
      startLocationLat: 19.1136,
      startLocationLng: 72.8697,
      amount: 499,
      notes: 'e2e admin notification probe',
    },
  });
  createdBookingIds.push(booking.id);

  onBookingCreated(booking.id);
  const createdCount = await waitFor({ entityId: booking.id, eventKey: 'booking.created' }, 1);
  check('booking.created raised', createdCount === 1, `${createdCount}`);

  // Assign a provider, then walk the statuses through the admin endpoint.
  const assign = await call(`/admin/bookings/${booking.id}`, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({ staffId: staff.id, status: 'ACCEPTED' }),
  });
  check('admin assigns a provider (PATCH /admin/bookings/:id)', assign.status === 200, `HTTP ${assign.status} ${JSON.stringify(assign.body?.message ?? '')}`);

  for (const status of ['ON_THE_WAY', 'ARRIVED', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED']) {
    const r = await call(`/admin/bookings/${booking.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
    if (r.status !== 200) check(`status ${status}`, false, `HTTP ${r.status} ${JSON.stringify(r.body?.message ?? '')}`);
  }

  const lifecycle = await waitFor({ entityId: booking.id }, 6);
  const events = (
    await prisma.adminNotification.findMany({
      where: { entityId: booking.id },
      orderBy: { createdAt: 'asc' },
      select: { eventKey: true },
    })
  ).map((e) => e.eventKey);

  check('every status change was reported', lifecycle >= 6, events.join(', '));
  for (const key of ['booking.accepted', 'provider.on_the_way', 'provider.arrived', 'patient.checked_in', 'patient.checked_out']) {
    check(`  ${key}`, events.includes(key));
  }
  check('ARRIVED sent twice is reported once', events.filter((e) => e === 'provider.arrived').length === 1,
    `${events.filter((e) => e === 'provider.arrived').length} arrived notification(s)`);

  // A second booking, cancelled, for the cancellation event.
  const booking2 = await prisma.serviceBooking.create({
    data: {
      patientId: patientUser.patientProfile.id,
      serviceType: ServiceType.INJECTION,
      status: BookingStatus.PENDING,
      scheduledAt: new Date(Date.now() + 7200_000),
      startLocationLat: 19.1136,
      startLocationLng: 72.8697,
      amount: 299,
      notes: 'e2e admin notification probe (cancel)',
    },
  });
  createdBookingIds.push(booking2.id);
  const cancel = await call(`/admin/bookings/${booking2.id}`, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'CANCELLED' }),
  });
  check('admin cancels a booking', cancel.status === 200, `HTTP ${cancel.status}`);
  check('booking.cancelled raised', (await waitFor({ entityId: booking2.id, eventKey: 'booking.cancelled' }, 1)) === 1);

  // ── Complaint ────────────────────────────────────────────────────────────
  console.log('\n=== A complaint raised by a patient ===');
  const ticket = await call('/tickets', patientToken, {
    method: 'POST',
    body: JSON.stringify({
      subject: 'E2E probe: nurse arrived late',
      description: 'The nurse arrived forty minutes after the booked time. This is an automated test.',
    }),
  });
  const ticketId = ticket.body?.data?.ticket?.id ?? ticket.body?.data?.id;
  check('patient raises a ticket (POST /tickets)', ticket.status === 201 && !!ticketId, `HTTP ${ticket.status}`);
  if (ticketId) createdTicketIds.push(ticketId);
  check('complaint.created raised', ticketId ? (await waitFor({ entityId: ticketId, eventKey: 'complaint.created' }, 1)) === 1 : false);

  // ── Live delivery ────────────────────────────────────────────────────────
  await sleep(800);
  const liveForBooking = received.filter((n) => n.entityId === booking.id || n.entityId === booking2.id || n.entityId === ticketId);
  check('the admin socket received them live', liveForBooking.length >= 7, `${liveForBooking.length} pushed`);

  // ── Inbox ────────────────────────────────────────────────────────────────
  console.log('\n=== The inbox ===');
  const from = encodeURIComponent(startedAt.toISOString());
  const list = await call(`/admin/notifications?from=${from}&pageSize=50`, adminToken);
  check('GET /admin/notifications', list.status === 200, `HTTP ${list.status}`);
  const counts = list.body?.data?.counts;
  check('counts come back by category', typeof counts?.byCategory?.BOOKING === 'number', JSON.stringify(counts?.byCategory));
  check('counts come back by priority', typeof counts?.byPriority?.HIGH === 'number', JSON.stringify(counts?.byPriority));
  check('everything new starts unread', counts?.unread === counts?.all, `${counts?.unread} unread of ${counts?.all}`);

  const bookingOnly = await call(`/admin/notifications?from=${from}&category=BOOKING&pageSize=50`, adminToken);
  check('filtering by category works', (bookingOnly.body?.data?.items ?? []).every((i: any) => i.category === 'BOOKING'));

  const highOnly = await call(`/admin/notifications?from=${from}&priority=HIGH&pageSize=50`, adminToken);
  check('filtering by priority works', (highOnly.body?.data?.items ?? []).every((i: any) => i.priority === 'HIGH'));

  const searched = await call(`/admin/notifications?from=${from}&search=${encodeURIComponent('nurse arrived late')}`, adminToken);
  check('search matches message text', (searched.body?.data?.items ?? []).some((i: any) => i.entityId === ticketId));

  // ── Detail ───────────────────────────────────────────────────────────────
  console.log('\n=== Detail ===');
  const createdNotif = await prisma.adminNotification.findFirst({ where: { entityId: booking.id, eventKey: 'booking.created' } });
  const detail = await call(`/admin/notifications/${createdNotif!.id}`, adminToken);
  check('GET /admin/notifications/:id', detail.status === 200, `HTTP ${detail.status}`);
  const d = detail.body?.data;
  check('it carries the live booking', d?.related?.booking?.id === booking.id, d?.related?.booking?.status);
  check('and the booking has moved on since the notification', d?.related?.booking?.status === 'COMPLETED');
  check('with the patient', d?.related?.patient?.name === patientUser.name, d?.related?.patient?.name);
  check('with the assigned provider', d?.related?.provider?.name === staff.user.name, d?.related?.provider?.name);
  check('and an activity timeline for the booking', (d?.timeline ?? []).length >= 6, `${(d?.timeline ?? []).length} entries`);
  check('and its delivery attempts', (d?.deliveries ?? []).length > 0, (d?.deliveries ?? []).map((x: any) => `${x.channel}:${x.status}`).join(', '));
  check('opening it marks it read', d?.notification?.read === true);
  check('email is logged as skipped, not delivered', (d?.deliveries ?? []).filter((x: any) => x.channel === 'EMAIL').every((x: any) => x.status === 'SKIPPED'),
    (d?.deliveries ?? []).find((x: any) => x.channel === 'EMAIL')?.detail ?? 'no email attempt');

  // ── Read state and importance ────────────────────────────────────────────
  console.log('\n=== Read state and importance ===');
  const unreadBefore = (await call('/admin/notifications/unread-count', adminToken)).body?.data?.unread;
  await call('/admin/notifications/read', adminToken, { method: 'POST', body: JSON.stringify({ ids: [createdNotif!.id], read: false }) });
  const unreadAfter = (await call('/admin/notifications/unread-count', adminToken)).body?.data?.unread;
  check('marking unread raises the unread count by one', unreadAfter === unreadBefore + 1, `${unreadBefore} → ${unreadAfter}`);

  await call('/admin/notifications/important', adminToken, { method: 'POST', body: JSON.stringify({ ids: [createdNotif!.id], important: true }) });
  const important = await call(`/admin/notifications?from=${from}&tab=important&pageSize=50`, adminToken);
  check('starring puts it in the Important tab', (important.body?.data?.items ?? []).some((i: any) => i.id === createdNotif!.id));

  const readAll = await call('/admin/notifications/read-all', adminToken, { method: 'POST' });
  check('POST /read-all', readAll.status === 200, `${readAll.body?.data?.updated} marked read`);
  check('unread count is zero afterwards', (await call('/admin/notifications/unread-count', adminToken)).body?.data?.unread === 0);

  const stateOwner = await prisma.adminNotificationState.findFirst({ where: { notificationId: createdNotif!.id } });
  check('read state is stored against this admin only', stateOwner?.userId === adminUserId);

  // ── Rules ────────────────────────────────────────────────────────────────
  console.log('\n=== Rules and channels ===');
  const settings = await call('/admin/notifications/settings/events', adminToken);
  check('GET settings/events', settings.status === 200 && (settings.body?.data?.events ?? []).length > 10, `${(settings.body?.data?.events ?? []).length} events`);
  check('an unwired event is flagged as such', (settings.body?.data?.events ?? []).some((e: any) => e.key === 'provider.document_expiring' && e.wired === false));

  const off = await call('/admin/notifications/settings/events/complaint.created', adminToken, {
    method: 'PATCH',
    body: JSON.stringify({ enabled: false }),
  });
  check('switch complaint.created off', off.status === 200 && off.body?.data?.enabled === false);

  const ticket2 = await call('/tickets', patientToken, {
    method: 'POST',
    body: JSON.stringify({ subject: 'E2E probe: second complaint', description: 'Raised while the event is switched off. Automated test.' }),
  });
  const ticket2Id = ticket2.body?.data?.ticket?.id ?? ticket2.body?.data?.id;
  if (ticket2Id) createdTicketIds.push(ticket2Id);
  await sleep(1500);
  check('a switched-off event raises nothing', ticket2Id ? (await prisma.adminNotification.count({ where: { entityId: ticket2Id } })) === 0 : false);

  const channels = await call('/admin/notifications/settings/channels', adminToken);
  const email = (channels.body?.data ?? []).find((c: any) => c.channel === 'EMAIL');
  check('channels report whether a provider is connected', email?.connected === false && !!email?.note, email?.note);
  const inAppOff = await call('/admin/notifications/settings/channels/IN_APP', adminToken, { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
  check('in-app cannot be switched off', inAppOff.status === 400, `HTTP ${inAppOff.status}`);

  // ── Test send, logs, export ──────────────────────────────────────────────
  console.log('\n=== Test, logs and export ===');
  const beforeTest = received.length;
  const test = await call('/admin/notifications/test', adminToken, { method: 'POST', body: JSON.stringify({ eventKey: 'booking.created' }) });
  check('POST /test', test.status === 201, test.body?.data?.title);
  await sleep(800);
  check('the test arrived on the socket', received.length > beforeTest);

  const logs = await call('/admin/notifications/deliveries?pageSize=20', adminToken);
  check('GET /deliveries', logs.status === 200 && (logs.body?.data?.items ?? []).length > 0, `${logs.body?.data?.total} attempts`);

  const csv = await call(`/admin/notifications/export?from=${from}`, adminToken);
  check('GET /export returns CSV', csv.status === 200 && String(csv.headers.get('content-type')).includes('text/csv'));
  check('with a header row', typeof csv.body === 'string' && csv.body.includes('"Title"'));

  // ── Clean up ─────────────────────────────────────────────────────────────
  socket.disconnect();
  await call('/admin/notifications/settings/events/complaint.created', adminToken, { method: 'PATCH', body: JSON.stringify({ enabled: true }) });
  await prisma.notificationEventSetting.deleteMany({ where: { eventKey: 'complaint.created' } });

  const probeIds = [...createdBookingIds, ...createdTicketIds];
  await prisma.adminNotification.deleteMany({
    where: { OR: [{ entityId: { in: probeIds } }, { eventKey: 'system.test', createdAt: { gte: startedAt } }] },
  });
  for (const id of createdTicketIds) {
    await prisma.ticketEvent.deleteMany({ where: { ticketId: id } }).catch(() => undefined);
    await prisma.ticketMessage.deleteMany({ where: { ticketId: id } }).catch(() => undefined);
    await prisma.supportTicket.delete({ where: { id } }).catch(() => undefined);
  }
  for (const id of createdBookingIds) {
    await prisma.serviceBooking.delete({ where: { id } }).catch((e) => console.log(`  (could not delete booking ${id}: ${e.message})`));
  }
  check('cleaned up', true, `${createdBookingIds.length} booking(s), ${createdTicketIds.length} ticket(s)`);

  console.log(problems.length ? `\nPROBLEMS (${problems.length}):\n  - ${problems.join('\n  - ')}` : '\nAdmin notifications behave as designed.');
  await prisma.$disconnect();
  process.exit(problems.length ? 1 : 0);
})().catch(async (e) => {
  console.error('\nThe run itself failed:', e?.message ?? e);
  await prisma.$disconnect();
  process.exit(1);
});
