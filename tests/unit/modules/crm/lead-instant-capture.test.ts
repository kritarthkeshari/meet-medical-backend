/**
 * Instant lead capture: a new number signing in, and a patient opening a
 * service detail page, raise a lead at once; repeat views of the same service
 * bump one lead (view count + last activity) instead of making duplicates; and
 * lead lists put the most recently active lead first.
 *
 * Prisma is replaced by a tiny in-memory store so the dedupe and ordering are
 * exercised for real rather than asserted against canned return values.
 */

type Row = Record<string, any>;

const store: { leads: Row[]; activities: Row[]; users: Row[]; bookings: Row[] } = { leads: [], activities: [], users: [], bookings: [] };
let seq = 0;
let clock = new Date('2026-11-18T09:00:00Z').getTime();

const applyData = (row: Row, data: Row) => {
  for (const [k, v] of Object.entries(data)) {
    if (k === 'activities') {
      if (v?.create) store.activities.push({ ...v.create, leadId: row.id, createdAt: new Date(clock) });
      continue;
    }
    if (v && typeof v === 'object' && 'increment' in v) row[k] = (row[k] ?? 0) + v.increment;
    else row[k] = v;
  }
  row.updatedAt = new Date(clock);
  return row;
};

const matches = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([k, v]) => {
    if (k === 'AND') return (v as Row[]).every((w) => matches(row, w));
    if (k === 'OR') return (v as Row[]).some((w) => matches(row, w));
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return (v.in as unknown[]).includes(row[k]);
      if ('gte' in v) return row[k] != null && row[k] >= v.gte;
      return true;
    }
    return v === null ? row[k] == null : row[k] === v;
  });

const sortBy = (rows: Row[], orderBy: Row[] | Row | undefined) => {
  const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []).map((o) => Object.entries(o)[0] as [string, any]);
  return [...rows].sort((a, b) => {
    for (const [k, dir] of keys) {
      const d = typeof dir === 'string' ? dir : dir.sort;
      const av = a[k] instanceof Date ? a[k].getTime() : a[k];
      const bv = b[k] instanceof Date ? b[k].getTime() : b[k];
      if (av === bv) continue;
      return (av < bv ? -1 : 1) * (d === 'desc' ? -1 : 1);
    }
    return 0;
  });
};

const mockPrisma = {
  user: { findUnique: jest.fn(async ({ where }: Row) => store.users.find((u) => u.id === where.id) ?? null) },
  leadSettings: {
    upsert: jest.fn(async () => ({
      id: '1',
      captureSignups: true,
      captureServiceViews: true,
      reopenWithinDays: 14,
      autoAssign: false,
      firstContactMinutes: 30,
      hotFirstContactMinutes: 10,
    })),
  },
  crmLead: {
    findUnique: jest.fn(async ({ where }: Row) => store.leads.find((l) => l.openKey === where.openKey) ?? null),
    findFirst: jest.fn(async ({ where }: Row) => store.leads.find((l) => matches(l, where)) ?? null),
    findMany: jest.fn(async ({ where, orderBy }: Row) => sortBy(store.leads.filter((l) => matches(l, where)), orderBy)),
    count: jest.fn(async ({ where }: Row) => store.leads.filter((l) => matches(l, where)).length),
    create: jest.fn(async ({ data }: Row) => {
      if (data.openKey && store.leads.some((l) => l.openKey === data.openKey)) throw new Error('duplicate openKey');
      const row = applyData({ id: `lead-${++seq}`, createdAt: new Date(clock), assignedTo: null }, data);
      store.leads.push(row);
      return row;
    }),
    update: jest.fn(async ({ where, data }: Row) => applyData(store.leads.find((l) => l.id === where.id)!, data)),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const rows = store.leads.filter((l) => l.id === where.id && l.convertedBookingId == null);
      rows.forEach((r) => applyData(r, data));
      return { count: rows.length };
    }),
  },
  crmLeadActivity: { create: jest.fn() },
  checkoutIntent: { update: jest.fn(async ({ data }: Row) => data), findUnique: jest.fn(), updateMany: jest.fn() },
  serviceBooking: { findFirst: jest.fn(async ({ where }: Row) => store.bookings.find((b) => b.userId === where.patient.userId) ?? null) },
  nursingRequest: { findFirst: jest.fn(async () => null) },
  doctorBooking: { findFirst: jest.fn(async () => null) },
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
jest.mock('../../../../src/utils/emitter', () => ({ __esModule: true, default: { on: jest.fn(), emit: jest.fn() } }));
jest.mock('../../../../src/modules/admin-notifications/admin-notifications.hooks', () => ({
  __esModule: true,
  onLeadCaptured: jest.fn(),
  onLeadConverted: jest.fn(),
  onLeadSlaBreached: jest.fn(),
}));

import { captureIntentIfInstant, captureServiceView, onBookingCreated, captureSignIn, isIntentDue, onPatientSignedIn, onServiceViewed } from '../../../../src/modules/crm/lead-capture.service';
import { listLeads } from '../../../../src/modules/crm/leads.service';

const flush = () => new Promise((r) => setImmediate(r));
const tick = (minutes: number) => {
  clock += minutes * 60_000;
  jest.setSystemTime(clock);
};
const admin = { id: 'admin-1', role: 'ADMIN' as any };

beforeEach(() => {
  store.leads = [];
  store.activities = [];
  store.bookings = [];
  store.users = [
    { id: 'u1', name: 'Asha', phone: '+919000000001', email: null, role: 'PATIENT', status: 'ACTIVE' },
    { id: 'u2', name: 'Ravi', phone: '+919000000002', email: null, role: 'PATIENT', status: 'ACTIVE' },
    { id: 'nurse', name: 'Nurse', phone: '+919000000009', email: null, role: 'STAFF', status: 'ACTIVE' },
  ];
  seq = 0;
  clock = new Date('2026-11-18T09:00:00Z').getTime();
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
  jest.setSystemTime(clock);
});

afterEach(() => jest.useRealTimers());

describe('sign-in capture', () => {
  it('creates a lead the moment a new number signs up, with no wait', async () => {
    onPatientSignedIn({ id: 'u1', role: 'PATIENT' }, { isNew: true, method: 'OTP' });
    await flush();
    await flush();

    expect(store.leads).toHaveLength(1);
    expect(store.leads[0]).toMatchObject({
      userId: 'u1',
      phone: '+919000000001',
      trigger: 'SIGNUP_NO_BOOKING',
      openKey: 'u1:ANY',
      status: 'NEW',
    });
    expect(store.leads[0].lastActivityAt).toEqual(new Date(clock));
  });

  it('does not create a second lead when the same number signs in again', async () => {
    await captureSignIn('u1', { isNew: true });
    await captureSignIn('u1', { method: 'PASSWORD' });
    expect(store.leads).toHaveLength(1);
  });

  it('skips an existing customer who has booked before, and non-patients', async () => {
    store.bookings.push({ id: 'b1', userId: 'u2' });
    await captureSignIn('u2', { method: 'PASSWORD' });
    onPatientSignedIn({ id: 'nurse', role: 'STAFF' }, { isNew: true });
    await flush();
    expect(store.leads).toHaveLength(0);
  });

  it('never throws into the login, even when the database fails', async () => {
    mockPrisma.leadSettings.upsert.mockRejectedValueOnce(new Error('db down'));
    expect(() => onPatientSignedIn({ id: 'u1', role: 'PATIENT' }, { isNew: true })).not.toThrow();
    await flush();
    expect(store.leads).toHaveLength(0);
  });
});

describe('service-view capture', () => {
  it('creates a lead on the first view of a service detail page, immediately', async () => {
    onServiceViewed('u1', 'PATIENT', { serviceType: 'NURSE_VISIT' as any, serviceLabel: 'Wound dressing', price: 699, source: 'app' });
    await flush();
    await flush();

    expect(store.leads).toHaveLength(1);
    expect(store.leads[0]).toMatchObject({
      trigger: 'SERVICE_VIEWED',
      serviceType: 'NURSE_VISIT',
      serviceLabel: 'Wound dressing',
      openKey: 'u1:NURSE_VISIT:wound-dressing',
      viewCount: 1,
      attempts: 1,
    });
    expect(store.leads[0].lastViewedAt).toEqual(new Date(clock));
  });

  it('turns the sign-in lead into the service lead rather than adding a second one', async () => {
    await captureSignIn('u1', { isNew: true });
    await captureServiceView('u1', { serviceType: 'LAB_TEST' as any });
    expect(store.leads).toHaveLength(1);
    expect(store.leads[0]).toMatchObject({ openKey: 'u1:LAB_TEST', trigger: 'SERVICE_VIEWED', viewCount: 1 });
  });

  it('a repeat view raises the count and bumps last activity — no duplicate', async () => {
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any });
    const firstSeen = store.leads[0].lastActivityAt;
    tick(5);
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any });
    tick(5);
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any });

    expect(store.leads).toHaveLength(1);
    expect(store.leads[0].viewCount).toBe(3);
    expect(store.leads[0].attempts).toBe(1); // views are not drop-outs
    expect(store.leads[0].lastActivityAt.getTime()).toBeGreaterThan(firstSeen.getTime());
    expect(store.leads[0].lastActivityAt).toEqual(new Date(clock));
    // Every view counts, but the log gets one line per service per day.
    expect(store.activities.filter((a) => a.leadId === store.leads[0].id)).toHaveLength(1);
  });

  it('keeps one lead per service: a different service is its own lead', async () => {
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any });
    await captureServiceView('u1', { serviceType: 'PHYSIOTHERAPY' as any });
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any });
    expect(store.leads.map((l) => l.openKey).sort()).toEqual(['u1:NURSE_VISIT', 'u1:PHYSIOTHERAPY']);
    expect(store.leads.find((l) => l.openKey === 'u1:NURSE_VISIT')!.viewCount).toBe(2);
  });

  it('ignores views from anyone who is not a signed-in patient', async () => {
    onServiceViewed(undefined, undefined, { serviceType: 'NURSE_VISIT' as any });
    onServiceViewed('nurse', 'STAFF', { serviceType: 'NURSE_VISIT' as any });
    await flush();
    expect(store.leads).toHaveLength(0);
  });
});

describe('lead list ordering', () => {
  it('sorts newest activity first, so a re-viewed lead jumps to the top', async () => {
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any });
    tick(10);
    await captureServiceView('u2', { serviceType: 'LAB_TEST' as any });

    let list = await listLeads(admin, {});
    expect(list.items.map((l) => l.phone)).toEqual(['+919000000002', '+919000000001']);

    tick(10);
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any }); // Asha comes back

    list = await listLeads(admin, {});
    expect(list.items.map((l) => l.phone)).toEqual(['+919000000001', '+919000000002']);
    expect(list.items[0].viewCount).toBe(2);
    expect(mockPrisma.crmLead.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ orderBy: [{ lastActivityAt: 'desc' }, { createdAt: 'desc' }] }),
    );
  });
});

describe('checkout waits set to 0 minutes', () => {
  const base = {
    id: 'intent-1', userId: 'u1', status: 'ACTIVE', serviceType: 'NURSE_VISIT', serviceLabel: 'Wound dressing',
    step: 'Address', stepIndex: 3, stepCount: 5, failedAt: null, paymentState: null, paymentMethod: null,
    bookingId: null, leftAt: null, details: null, flow: 'quick_care', amount: null, scheduledFor: null,
    city: null, address: null, lat: null, lng: null, failureReason: null, failureKind: null,
  };
  const settings = (over: Row = {}) => ({
    id: '1', captureAbandoned: true, capturePayment: true, captureFailed: true,
    abandonAfterMinutes: 30, leftAfterMinutes: 5, failedAfterMinutes: 10, paymentAbandonAfterMinutes: 15,
    captureSignups: true, captureServiceViews: true, reopenWithinDays: 14, autoAssign: false,
    firstContactMinutes: 30, hotFirstContactMinutes: 10, ...over,
  });

  it('is due the moment it happens when the wait is 0, and not before with a wait', () => {
    const now = new Date(clock);
    const left = { ...base, leftAt: now, lastSeenAt: now } as any;
    expect(isIntentDue(left, settings() as any, now)).toBe(false);
    expect(isIntentDue(left, settings({ leftAfterMinutes: 0 }) as any, now)).toBe(true);
    const refused = { ...base, failedAt: now, lastSeenAt: now } as any;
    expect(isIntentDue(refused, settings({ failedAfterMinutes: 0 }) as any, now)).toBe(true);
    const paying = { ...base, paymentState: 'DISMISSED', lastSeenAt: now } as any;
    expect(isIntentDue(paying, settings() as any, now)).toBe(false);
    expect(isIntentDue(paying, settings({ paymentAbandonAfterMinutes: 0 }) as any, now)).toBe(true);
  });

  it('raises the lead straight away, without waiting for the sweep', async () => {
    mockPrisma.leadSettings.upsert.mockResolvedValue(settings({ leftAfterMinutes: 0 }) as any);
    mockPrisma.checkoutIntent.findUnique.mockResolvedValue({ ...base, leftAt: new Date(clock), lastSeenAt: new Date(clock), createdAt: new Date(clock) });

    captureIntentIfInstant('intent-1');
    for (let i = 0; i < 6; i++) await flush();

    expect(store.leads).toHaveLength(1);
    expect(store.leads[0]).toMatchObject({ trigger: 'CHECKOUT_ABANDONED', openKey: 'u1:NURSE_VISIT:wound-dressing', lastStep: 'Address' });
    expect(mockPrisma.checkoutIntent.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: 'intent-1' }, data: expect.objectContaining({ status: 'ABANDONED' }) }),
    );
  });

  it('leaves it to the sweep when no wait is 0', async () => {
    mockPrisma.leadSettings.upsert.mockResolvedValue(settings() as any);
    captureIntentIfInstant('intent-1');
    for (let i = 0; i < 4; i++) await flush();
    expect(mockPrisma.checkoutIntent.findUnique).not.toHaveBeenCalled();
    expect(store.leads).toHaveLength(0);
  });
});

describe('one lead per individual service', () => {
  it('keeps two services of the same kind as two leads, each with its own views', async () => {
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any, serviceLabel: 'Vital Signs Monitoring' });
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any, serviceLabel: 'Wound Dressing' });
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any, serviceLabel: 'Vital Signs Monitoring' });

    expect(store.leads.map((l) => l.openKey).sort()).toEqual([
      'u1:NURSE_VISIT:vital-signs-monitoring',
      'u1:NURSE_VISIT:wound-dressing',
    ]);
    const vitals = store.leads.find((l) => l.serviceLabel === 'Vital Signs Monitoring')!;
    const wound = store.leads.find((l) => l.serviceLabel === 'Wound Dressing')!;
    expect(vitals.viewCount).toBe(2);
    expect(wound.viewCount).toBe(1);
  });

  it('does not let one service fold into a category lead about another service', async () => {
    store.leads.push({ id: 'old', userId: 'u1', openKey: 'u1:NURSE_VISIT', serviceType: 'NURSE_VISIT', serviceLabel: 'Vital Signs Monitoring',
      trigger: 'CHECKOUT_ABANDONED', attempts: 1, viewCount: 0, temperature: 'WARM', status: 'NEW', createdAt: new Date(clock) });
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any, serviceLabel: 'Wound Dressing' });
    expect(store.leads).toHaveLength(2);
    expect(store.leads.find((l) => l.id === 'old')!.serviceLabel).toBe('Vital Signs Monitoring');
  });

  it('booking one service converts only the lead for that service', async () => {
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any, serviceLabel: 'Vital Signs Monitoring' });
    await captureServiceView('u1', { serviceType: 'NURSE_VISIT' as any, serviceLabel: 'Wound Dressing' });
    mockPrisma.leadSettings.upsert.mockResolvedValue({ id: '1', reopenWithinDays: 14 } as any);

    onBookingCreated({ userId: 'u1', bookingId: 'b-1', serviceType: 'NURSE_VISIT' as any, serviceLabel: 'Wound Dressing', amount: 500 });
    for (let i = 0; i < 8; i++) await flush();

    expect(store.leads.find((l) => l.serviceLabel === 'Wound Dressing')!.status).toBe('CONVERTED');
    expect(store.leads.find((l) => l.serviceLabel === 'Vital Signs Monitoring')!.status).toBe('NEW');
  });
});
