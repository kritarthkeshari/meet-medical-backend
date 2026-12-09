import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// Run through scripts/test-care-program.mjs, which supplies a throwaway
// database. Drives the care program end to end through the real routes,
// validation, auth, Prisma and Postgres for all three audiences: patient,
// assigned provider and admin. Redis is stubbed with an in-memory map so the
// versioned read cache and its invalidation are exercised too.
jest.mock('../../src/utils/logger', () => ({ __esModule: true, logAudit: jest.fn(), default: {
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), http: jest.fn(),
} }));
jest.mock('../../src/utils/redis', () => {
  const store = new Map<string, string>();
  const api = {
    on: jest.fn(), status: 'ready', quit: jest.fn(), disconnect: jest.fn(),
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => { store.set(k, v); return 'OK'; }),
    del: jest.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
    incr: jest.fn(async (k: string) => { const n = Number(store.get(k) ?? '0') + 1; store.set(k, String(n)); return n; }),
    expire: jest.fn(async () => 1),
    setex: jest.fn(async (k: string, _t: number, v: string) => { store.set(k, v); return 'OK'; }),
    __store: store,
  };
  return { __esModule: true, isRedisReady: () => true, redis: api, default: api };
});
jest.mock('../../src/modules/notifications/notifications.service', () => ({
  __esModule: true,
  NotificationsService: { sendNotificationToUser: jest.fn(async () => undefined) },
}));

import prisma from '../../src/utils/prisma';
import config from '../../src/config';
import { errorHandler } from '../../src/middleware/error.middleware';
import { adminSessionBinding } from '../../src/utils/admin-session';
import subscriptionRoutes from '../../src/modules/subscriptions/subscriptions.routes';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { decide } from '../../src/modules/access-control/modules';
import { addDays, istDay } from '../../src/modules/subscriptions/subscriptions.care.core';

if (process.env.CARE_PROGRAM_REAL_DB !== '1' || !/127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('Refusing to run: this suite writes, and needs the isolated database from scripts/test-care-program.mjs.');
}

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api/v1/subscriptions', subscriptionRoutes);
app.use(errorHandler);

let seq = 0;
const phone = () => `+9198${String(Date.now()).slice(-6)}${String(++seq).padStart(2, '0')}`;
const sign = (user: { id: string; phone: string | null; role: string; passwordHash?: string | null }) =>
  `Bearer ${jwt.sign({ userId: user.id, phone: user.phone, role: user.role, ...(user.role === 'ADMIN' ? { adminSession: adminSessionBinding(user as never) } : {}) }, config.JWT_SECRET)}`;

const auth = { patient: '', otherPatient: '', provider: '', outsider: '', admin: '' };
let subId = '';
let memberId = '';
let otherMemberId = '';
const today = istDay();

const paths = {
  patient: () => `/api/v1/subscriptions/my/${subId}/members/${memberId}/care`,
  provider: () => `/api/v1/subscriptions/provider/subscriptions/${subId}/members/${memberId}/care`,
  admin: () => `/api/v1/subscriptions/admin/subscriptions/${subId}/members/${memberId}/care`,
};
const as = (token: string) => ({
  get: (url: string) => request(app).get(url).set('Authorization', token),
  post: (url: string, body: object = {}) => request(app).post(url).set('Authorization', token).send(body),
  patch: (url: string, body: object) => request(app).patch(url).set('Authorization', token).send(body),
  del: (url: string) => request(app).delete(url).set('Authorization', token),
});

async function makeUser(role: 'PATIENT' | 'STAFF' | 'ADMIN', name: string) {
  return prisma.user.create({ data: { name, phone: phone(), role, status: 'ACTIVE' } });
}

beforeAll(async () => {
  const patientUser = await makeUser('PATIENT', 'Asha Prasad');
  const patient = await prisma.patientProfile.create({ data: { userId: patientUser.id } });
  const otherUser = await makeUser('PATIENT', 'Someone Else');
  await prisma.patientProfile.create({ data: { userId: otherUser.id } });
  const staffUser = await makeUser('STAFF', 'Sonali Kamble');
  const staff = await prisma.staffProfile.create({ data: { userId: staffUser.id, staffType: 'NURSE' } as never });
  const outsiderUser = await makeUser('STAFF', 'Not On Plan');
  await prisma.staffProfile.create({ data: { userId: outsiderUser.id, staffType: 'NURSE' } as never });
  const adminUser = await makeUser('ADMIN', 'Care Desk');

  const plan = await prisma.subscriptionPlan.create({ data: { code: `care-${Date.now()}`, name: 'Elderly Care Premium', maxMembers: 2 } });
  const start = new Date(Date.now() - 10 * 86_400_000);
  const sub = await prisma.patientSubscription.create({
    data: {
      patientId: patient.id,
      planId: plan.id,
      planSnapshot: { id: plan.id, code: plan.code, name: plan.name, benefits: [] },
      billingCycle: 'MONTHLY',
      status: 'ACTIVE',
      startDate: start,
      endDate: new Date(start.getTime() + 30 * 86_400_000),
      basePrice: 1000,
      totalAmount: 1180,
      paymentStatus: 'PAID',
      members: { create: [{ name: 'Ram Prasad', relation: 'Father', age: 72, isPrimary: true }, { name: 'Sita Prasad', relation: 'Mother', age: 68 }] },
      providers: { create: [{ staffId: staff.id, role: 'NURSE' }] },
    },
    include: { members: { orderBy: { createdAt: 'asc' } } },
  });
  subId = sub.id;
  memberId = sub.members.find((m) => m.name === 'Ram Prasad')!.id;
  otherMemberId = sub.members.find((m) => m.name === 'Sita Prasad')!.id;

  auth.patient = sign(patientUser);
  auth.otherPatient = sign(otherUser);
  auth.provider = sign(staffUser);
  auth.outsider = sign(outsiderUser);
  auth.admin = sign(adminUser);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('access', () => {
  it('lets the owner, the assigned provider and admins read the same program', async () => {
    for (const [token, url] of [[auth.patient, paths.patient()], [auth.provider, paths.provider()], [auth.admin, paths.admin()]] as const) {
      const res = await as(token).get(url);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.data.member.name).toBe('Ram Prasad');
      expect(res.body.data.date).toBe(today);
    }
  });

  it('hides it from other patients and from providers not on the plan', async () => {
    expect((await as(auth.otherPatient).get(paths.patient())).status).toBe(404);
    expect((await as(auth.outsider).get(paths.provider())).status).toBe(404);
    // Members of another subscription cannot be reached through this one.
    const stranger = await as(auth.patient).get(`/api/v1/subscriptions/my/${subId}/members/00000000-0000-4000-8000-000000000000/care`);
    expect(stranger.status).toBe(404);
  });

  it('keeps patients and providers off the admin routes', async () => {
    expect((await as(auth.patient).get(paths.admin())).status).toBe(403);
    expect((await as(auth.provider).get(paths.admin())).status).toBe(403);
  });

  it('is covered by the subscriptions admin grant (GET = read, writes = write)', () => {
    const read = decide({ method: 'GET', path: `/api/v1/subscriptions/admin/subscriptions/${subId}/members/${memberId}/care`, body: {} }, { subscriptions: 'READ' } as never, { canDelete: false, dailyLimit: 0 } as never);
    const write = decide({ method: 'POST', path: `/api/v1/subscriptions/admin/subscriptions/${subId}/members/${memberId}/care/medicines`, body: {} }, { subscriptions: 'READ' } as never, { canDelete: false, dailyLimit: 0 } as never);
    expect(read.allowed).toBe(true);
    expect(write.allowed).toBe(false);
  });
});

describe('daily routine', () => {
  let providerItem = '';
  let patientItem = '';
  let waterItem = '';

  it('the care team adds a task and the family is told', async () => {
    (NotificationsService.sendNotificationToUser as jest.Mock).mockClear();
    const res = await as(auth.provider).post(`${paths.provider()}/routine`, { type: 'MORNING_CARE', title: 'Wake up & morning care', time: '06:30', description: 'Freshen up' });
    expect(res.status).toBe(201);
    providerItem = res.body.data.routine.items[0].id;
    expect(res.body.data.routine.items[0]).toMatchObject({ title: 'Wake up & morning care', createdByRole: 'PROVIDER', canEdit: true });
    expect(NotificationsService.sendNotificationToUser).toHaveBeenCalled();
  });

  it('the patient sees it immediately (cache invalidated) but cannot edit it beyond the reminder', async () => {
    const view = await as(auth.patient).get(paths.patient());
    const item = view.body.data.routine.items.find((i: { id: string }) => i.id === providerItem);
    expect(item).toMatchObject({ canEdit: false, reminderEnabled: true });

    expect((await as(auth.patient).patch(`${paths.patient()}/routine/${providerItem}`, { title: 'Changed' })).status).toBe(403);
    expect((await as(auth.patient).del(`${paths.patient()}/routine/${providerItem}`)).status).toBe(403);
    const reminder = await as(auth.patient).patch(`${paths.patient()}/routine/${providerItem}`, { reminderEnabled: false, remindBeforeMinutes: 10 });
    expect(reminder.status).toBe(200);
    expect(reminder.body.data.routine.items.find((i: { id: string }) => i.id === providerItem)).toMatchObject({ reminderEnabled: false, remindBeforeMinutes: 10 });
  });

  it('the patient adds and manages their own tasks', async () => {
    const res = await as(auth.patient).post(`${paths.patient()}/routine`, { type: 'ACTIVITY', title: 'Evening walk', time: '17:30', durationMinutes: 20, daysOfWeek: [1, 2, 3, 4, 5, 6, 7] });
    expect(res.status).toBe(201);
    patientItem = res.body.data.routine.items.find((i: { title: string }) => i.title === 'Evening walk').id;
    const water = await as(auth.patient).post(`${paths.patient()}/routine`, { type: 'HYDRATION', title: 'Water intake', time: '08:00', targetCount: 8 });
    waterItem = water.body.data.routine.items.find((i: { title: string }) => i.title === 'Water intake').id;
    expect((await as(auth.patient).patch(`${paths.patient()}/routine/${patientItem}`, { time: '18:00' })).body.data.routine.items.find((i: { id: string }) => i.id === patientItem).time).toBe('18:00');
  });

  it('refuses bad input', async () => {
    expect((await as(auth.patient).post(`${paths.patient()}/routine`, { type: 'MEAL', title: 'Lunch', time: '25:00' })).status).toBe(400);
    expect((await as(auth.patient).post(`${paths.patient()}/routine`, { type: 'NOPE', title: 'Lunch', time: '13:00' })).status).toBe(400);
  });

  it('ticks tasks off, counts water toward its target, and undoes', async () => {
    let r = await as(auth.patient).post(`${paths.patient()}/routine/${providerItem}/log`, { date: today, status: 'DONE' });
    expect(r.status).toBe(200);
    expect(r.body.data.routine.done).toBe(1);

    r = await as(auth.patient).post(`${paths.patient()}/routine/${waterItem}/log`, { date: today, status: 'IN_PROGRESS', count: 4 });
    expect(r.body.data.routine.items.find((i: { id: string }) => i.id === waterItem).log).toMatchObject({ status: 'IN_PROGRESS', count: 4 });
    r = await as(auth.provider).post(`${paths.provider()}/routine/${waterItem}/log`, { date: today, status: 'IN_PROGRESS', count: 8 });
    expect(r.body.data.routine.items.find((i: { id: string }) => i.id === waterItem).log).toMatchObject({ status: 'DONE', count: 8, loggedBy: 'Care team' });

    r = await as(auth.patient).post(`${paths.patient()}/routine/${providerItem}/log`, { date: today, status: 'PENDING' });
    expect(r.body.data.routine.items.find((i: { id: string }) => i.id === providerItem).log).toBeNull();
    expect(r.body.data.activity.some((a: { kind: string; title: string }) => a.kind === 'ROUTINE' && a.title === 'Water intake')).toBe(true);
  });

  it('will not log the future or long-past days for a patient', async () => {
    expect((await as(auth.patient).post(`${paths.patient()}/routine/${patientItem}/log`, { date: addDays(today, 1), status: 'DONE' })).status).toBe(400);
    expect((await as(auth.patient).post(`${paths.patient()}/routine/${patientItem}/log`, { date: addDays(today, -8), status: 'DONE' })).status).toBe(400);
    expect((await as(auth.admin).post(`${paths.admin()}/routine/${patientItem}/log`, { date: addDays(today, -8), status: 'DONE' })).status).toBe(200);
  });

  it('survives two people ticking the same task at once', async () => {
    const results = await Promise.all([
      as(auth.patient).post(`${paths.patient()}/routine/${patientItem}/log`, { date: today, status: 'DONE' }),
      as(auth.provider).post(`${paths.provider()}/routine/${patientItem}/log`, { date: today, status: 'DONE' }),
      as(auth.admin).post(`${paths.admin()}/routine/${patientItem}/log`, { date: today, status: 'DONE' }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await prisma.careRoutineLog.count({ where: { itemId: patientItem, date: today } })).toBe(1);
  });

  it('refuses a stale edit (optimistic concurrency)', async () => {
    const view = await as(auth.admin).get(paths.admin());
    const loaded = view.body.data.routine.items.find((i: { id: string }) => i.id === providerItem).updatedAt;
    expect((await as(auth.provider).patch(`${paths.provider()}/routine/${providerItem}`, { title: 'Morning care', expectedUpdatedAt: loaded })).status).toBe(200);
    const stale = await as(auth.admin).patch(`${paths.admin()}/routine/${providerItem}`, { title: 'Overwrite', expectedUpdatedAt: loaded });
    expect(stale.status).toBe(409);
  });

  it('reorders and deletes', async () => {
    const r = await as(auth.admin).post(`${paths.admin()}/routine/reorder`, { ids: [waterItem, patientItem, providerItem] });
    expect(r.body.data.routine.items.map((i: { id: string }) => i.id)).toEqual([waterItem, patientItem, providerItem]);
    const d = await as(auth.patient).del(`${paths.patient()}/routine/${patientItem}`);
    expect(d.status).toBe(200);
    expect(d.body.data.routine.items.some((i: { id: string }) => i.id === patientItem)).toBe(false);
  });
});

describe('medicines', () => {
  let rx = '';
  let own = '';

  it('the care team prescribes with times, stock and a reason', async () => {
    const res = await as(auth.provider).post(`${paths.provider()}/medicines`, {
      name: 'Amlodipine', strength: '5 mg', dose: '1 tablet', times: ['20:00', '07:00'], reason: 'For blood pressure', stockQuantity: 16, prescribedBy: 'Dr. Anil Mehta',
    });
    expect(res.status).toBe(201);
    const m = res.body.data.medicines.list[0];
    rx = m.id;
    expect(m).toMatchObject({ times: ['07:00', '20:00'], status: 'ACTIVE', dueToday: true, createdByRole: 'PROVIDER', daysLeft: 8, lowStock: false });
    expect(m.doses).toHaveLength(2);
    expect(res.body.data.medicines.today.total).toBe(2);
  });

  it('refuses a duplicate active medicine', async () => {
    const dup = await as(auth.admin).post(`${paths.admin()}/medicines`, { name: 'amlodipine', strength: '5 mg', dose: '1 tablet', times: ['09:00'] });
    expect(dup.status).toBe(409);
  });

  it('the patient adds what they are already taking; the care team is told', async () => {
    (NotificationsService.sendNotificationToUser as jest.Mock).mockClear();
    const res = await as(auth.patient).post(`${paths.patient()}/medicines`, { name: 'Vitamin D3', strength: '1000 IU', dose: '1 capsule', form: 'CAPSULE', times: ['09:00'] });
    expect(res.status).toBe(201);
    own = res.body.data.medicines.list.find((m: { name: string }) => m.name === 'Vitamin D3').id;
    expect(NotificationsService.sendNotificationToUser).toHaveBeenCalled();
    // ...and the provider sees it on their side.
    const team = await as(auth.provider).get(paths.provider());
    expect(team.body.data.medicines.list.find((m: { id: string }) => m.id === own)).toMatchObject({ addedBy: 'Family', canEdit: true });
  });

  it('the patient cannot change or stop a prescription, only its reminder and stock', async () => {
    expect((await as(auth.patient).patch(`${paths.patient()}/medicines/${rx}`, { dose: '2 tablets' })).status).toBe(403);
    expect((await as(auth.patient).patch(`${paths.patient()}/medicines/${rx}`, { status: 'STOPPED' })).status).toBe(403);
    expect((await as(auth.patient).del(`${paths.patient()}/medicines/${rx}`)).status).toBe(403);
    expect((await as(auth.patient).patch(`${paths.patient()}/medicines/${rx}`, { remindBeforeMinutes: 15 })).status).toBe(200);
  });

  it('marks doses taken, moves stock exactly once, and gives it back on undo', async () => {
    let r = await as(auth.patient).post(`${paths.patient()}/medicines/${rx}/log`, { date: today, time: '07:00', status: 'TAKEN' });
    expect(r.status).toBe(200);
    let m = r.body.data.medicines.list.find((x: { id: string }) => x.id === rx);
    expect(m.stockQuantity).toBe(15);
    expect(m.doses[0]).toMatchObject({ time: '07:00', status: 'TAKEN', loggedBy: 'Family' });

    // Taken again from another device: no double count.
    r = await as(auth.provider).post(`${paths.provider()}/medicines/${rx}/log`, { date: today, time: '07:00', status: 'TAKEN' });
    expect(r.body.data.medicines.list.find((x: { id: string }) => x.id === rx).stockQuantity).toBe(15);

    r = await as(auth.patient).post(`${paths.patient()}/medicines/${rx}/log`, { date: today, time: '07:00', status: 'SKIPPED' });
    m = r.body.data.medicines.list.find((x: { id: string }) => x.id === rx);
    expect(m.stockQuantity).toBe(16);
    expect(m.doses[0].status).toBe('SKIPPED');

    r = await as(auth.patient).post(`${paths.patient()}/medicines/${rx}/log`, { date: today, time: '07:00', status: 'PENDING' });
    expect(r.body.data.medicines.list.find((x: { id: string }) => x.id === rx).doses[0].status).toBeNull();
  });

  it('keeps stock right when many devices tap "taken" at the same moment', async () => {
    const taps = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      as([auth.patient, auth.provider, auth.admin][i % 3]).post(`${[paths.patient(), paths.provider(), paths.admin()][i % 3]}/medicines/${rx}/log`, { date: today, time: '20:00', status: 'TAKEN' })));
    expect(taps.every((t) => t.status === 200)).toBe(true);
    const row = await prisma.careMedicine.findUniqueOrThrow({ where: { id: rx } });
    expect(row.stockQuantity).toBe(15);
    expect(await prisma.careMedicineLog.count({ where: { medicineId: rx, date: today, time: '20:00' } })).toBe(1);
  });

  it('refuses a dose at a time that is not scheduled', async () => {
    expect((await as(auth.patient).post(`${paths.patient()}/medicines/${rx}/log`, { date: today, time: '12:00', status: 'TAKEN' })).status).toBe(400);
  });

  it('computes today and weekly adherence', async () => {
    const r = await as(auth.admin).get(paths.admin());
    const { today: t, weekly, last7 } = r.body.data.medicines;
    expect(t.total).toBe(3); // two Amlodipine doses + one Vitamin D3
    expect(t.taken).toBe(1);
    expect(weekly).toHaveLength(7);
    expect(weekly[6].date).toBe(today);
    expect(last7.total).toBeGreaterThanOrEqual(3);
  });

  it('flags low stock, sends a refill reminder, and refills', async () => {
    await as(auth.admin).post(`${paths.admin()}/medicines/${rx}/refill`, { quantity: 3, mode: 'SET' });
    let r = await as(auth.admin).get(paths.admin());
    expect(r.body.data.medicines.refillAlerts.map((a: { id: string }) => a.id)).toContain(rx);
    r = await as(auth.patient).post(`${paths.patient()}/medicines/${rx}/refill`, { quantity: 30 });
    expect(r.body.data.medicines.list.find((x: { id: string }) => x.id === rx).stockQuantity).toBe(33);
    expect(r.body.data.medicines.refillAlerts.map((a: { id: string }) => a.id)).not.toContain(rx);
  });

  it('stopping a course keeps its history; deleting one with history archives it', async () => {
    let r = await as(auth.provider).patch(`${paths.provider()}/medicines/${rx}`, { status: 'STOPPED' });
    let m = r.body.data.medicines.list.find((x: { id: string }) => x.id === rx);
    expect(m).toMatchObject({ status: 'STOPPED', endDate: today });
    expect(r.body.data.medicines.today.taken).toBe(1); // today's taken dose still counts

    r = await as(auth.provider).patch(`${paths.provider()}/medicines/${rx}`, { status: 'ACTIVE' });
    expect(r.body.data.medicines.list.find((x: { id: string }) => x.id === rx).status).toBe('ACTIVE');

    r = await as(auth.admin).del(`${paths.admin()}/medicines/${rx}`);
    m = r.body.data.medicines.list.find((x: { id: string }) => x.id === rx);
    expect(m.status).toBe('STOPPED');

    r = await as(auth.patient).del(`${paths.patient()}/medicines/${own}`);
    expect(r.body.data.medicines.list.some((x: { id: string }) => x.id === own)).toBe(false);
  });

  it('keeps one member\'s medicines apart from another\'s', async () => {
    const other = await as(auth.patient).get(`/api/v1/subscriptions/my/${subId}/members/${otherMemberId}/care`);
    expect(other.body.data.medicines.list).toHaveLength(0);
    expect((await as(auth.patient).post(`/api/v1/subscriptions/my/${subId}/members/${otherMemberId}/care/medicines/${rx}/log`, { date: today, time: '07:00', status: 'TAKEN' })).status).toBe(404);
  });
});

describe('vitals', () => {
  it('records readings from home and the care team, newest first, and shows them on the member dashboard', async () => {
    let r = await as(auth.patient).post(`${paths.patient()}/vitals`, { systolic: 120, diastolic: 80, pulse: 76, spo2: 98, sugar: 110, sugarContext: 'FASTING' });
    expect(r.status).toBe(201);
    expect(r.body.data.vitals.latest.bp).toMatchObject({ systolic: 120, diastolic: 80 });
    r = await as(auth.provider).post(`${paths.provider()}/vitals`, { temperature: 98.4, weight: 68.5 });
    expect(r.body.data.vitals.readings[0]).toMatchObject({ temperature: 98.4, source: 'Recorded by Sonali Kamble' });
    expect(r.body.data.vitals.latest.bp.systolic).toBe(120);

    const dash = await as(auth.patient).get(`/api/v1/subscriptions/my/${subId}/members/${memberId}/dashboard`);
    expect(dash.status).toBe(200);
    expect(dash.body.data.latest.systolic).toBe(120);
  });

  it('alerts the care team about out-of-range readings from home', async () => {
    (NotificationsService.sendNotificationToUser as jest.Mock).mockClear();
    await as(auth.patient).post(`${paths.patient()}/vitals`, { systolic: 168, diastolic: 102 });
    const calls = (NotificationsService.sendNotificationToUser as jest.Mock).mock.calls;
    expect(calls.some((c) => c[1] === 'Vitals need attention')).toBe(true);
  });

  it('validates readings', async () => {
    expect((await as(auth.patient).post(`${paths.patient()}/vitals`, { systolic: 120 })).status).toBe(400);
    expect((await as(auth.patient).post(`${paths.patient()}/vitals`, { note: 'nothing' })).status).toBe(400);
    expect((await as(auth.patient).post(`${paths.patient()}/vitals`, { spo2: 140 })).status).toBe(400);
  });

  it('lets the patient delete only their own home readings', async () => {
    const r = await as(auth.admin).get(paths.admin());
    const nurse = r.body.data.vitals.readings.find((x: { source: string }) => x.source.includes('Sonali'));
    const home = r.body.data.vitals.readings.find((x: { source: string }) => x.source === 'Recorded at home');
    expect((await as(auth.patient).del(`${paths.patient()}/vitals/${nurse.id}`)).status).toBe(403);
    expect((await as(auth.patient).del(`${paths.patient()}/vitals/${home.id}`)).status).toBe(200);
  });
});

describe('plan state', () => {
  it('freezes the program for patient and provider when the plan is cancelled, but not for admins', async () => {
    await prisma.patientSubscription.update({ where: { id: subId }, data: { status: 'CANCELLED' } });
    const view = await as(auth.patient).get(paths.patient());
    expect(view.status).toBe(200);
    expect(view.body.data.permissions).toEqual({ canManage: false, canWrite: false });
    expect((await as(auth.patient).post(`${paths.patient()}/vitals`, { pulse: 70 })).status).toBe(400);
    expect((await as(auth.provider).post(`${paths.provider()}/routine`, { type: 'MEAL', title: 'Lunch', time: '13:00' })).status).toBe(400);
    expect((await as(auth.admin).post(`${paths.admin()}/routine`, { type: 'MEAL', title: 'Lunch', time: '13:00' })).status).toBe(201);
    await prisma.patientSubscription.update({ where: { id: subId }, data: { status: 'ACTIVE' } });
  });
});
