import {
  CheckoutIntentStatus,
  LeadActivityType,
  LeadCallOutcome,
  LeadTemperature,
  LeadTrigger,
  Prisma,
  Role,
  ServiceType,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../utils/errors';
import {
  OPEN_STATUSES,
  SERVICE_LABEL,
  assignLead,
  getLeadSettings,
  runLeadSweeps,
  openKeyFor,
} from './lead-capture.service';

/**
 * The lead desk: what admins and support agents do with captured leads.
 *
 * Admins see and manage everything. A support agent sees the leads assigned to
 * them plus the unassigned pool they can claim from, and cannot reassign
 * someone else's lead or change the capture rules. Those limits are enforced
 * here, not only hidden in the UI.
 */

export interface Viewer {
  id: string;
  role: Role;
}

export const LOST_REASONS = [
  'Not interested',
  'Price too high',
  'Booked elsewhere',
  'Outside service area',
  'Just exploring',
  'Unreachable',
  'Wrong number',
  'Duplicate',
  'Other',
];

const isAdmin = (v: Viewer) => v.role === Role.ADMIN;

const UNANSWERED: LeadCallOutcome[] = [LeadCallOutcome.NO_ANSWER, LeadCallOutcome.BUSY, LeadCallOutcome.SWITCHED_OFF];

function assertCanSee(viewer: Viewer, lead: { assignedToId: string | null }) {
  if (isAdmin(viewer)) return;
  if (lead.assignedToId && lead.assignedToId !== viewer.id) {
    throw new ForbiddenError('This lead is assigned to someone else.');
  }
}

function assertCanWork(viewer: Viewer, lead: { assignedToId: string | null }) {
  if (isAdmin(viewer)) return;
  if (lead.assignedToId !== viewer.id) {
    throw new ForbiddenError('Claim this lead before working on it.');
  }
}

const money = (v: Prisma.Decimal | number | null | undefined) => (v == null ? null : Number(v));

// ─── Listing ─────────────────────────────────────────────────────────────────

export interface LeadFilters {
  scope?: 'all' | 'mine' | 'unassigned';
  tab?: 'open' | 'new' | 'contacted' | 'interested' | 'due' | 'overdue' | 'converted' | 'lost' | 'all';
  trigger?: LeadTrigger;
  serviceType?: ServiceType;
  temperature?: LeadTemperature;
  assignedToId?: string;
  search?: string;
  from?: Date;
  to?: Date;
  sort?: 'recent' | 'priority' | 'newest' | 'follow_up' | 'value';
  page?: number;
  pageSize?: number;
}

function scopeWhere(viewer: Viewer, scope: LeadFilters['scope']): Prisma.CrmLeadWhereInput {
  if (!isAdmin(viewer)) {
    return scope === 'unassigned'
      ? { assignedToId: null, status: { in: OPEN_STATUSES } }
      : { assignedToId: viewer.id };
  }
  if (scope === 'mine') return { assignedToId: viewer.id };
  if (scope === 'unassigned') return { assignedToId: null, status: { in: OPEN_STATUSES } };
  return {};
}

function tabWhere(tab: LeadFilters['tab'], now: Date): Prisma.CrmLeadWhereInput {
  const endOfToday = new Date(now);
  endOfToday.setHours(23, 59, 59, 999);
  switch (tab) {
    case 'open':
      return { status: { in: OPEN_STATUSES } };
    case 'new':
      return { status: 'NEW' };
    case 'contacted':
      return { status: 'CONTACTED' };
    case 'interested':
      return { status: { in: ['INTERESTED', 'QUALIFIED'] } };
    case 'due':
      return { status: { in: OPEN_STATUSES }, nextFollowUpAt: { lte: endOfToday } };
    case 'overdue':
      return {
        status: { in: OPEN_STATUSES },
        OR: [{ nextFollowUpAt: { lt: now } }, { firstContactedAt: null, firstContactDueAt: { lt: now } }],
      };
    case 'converted':
      return { status: 'CONVERTED' };
    case 'lost':
      return { status: 'LOST' };
    default:
      return {};
  }
}

function filterWhere(viewer: Viewer, f: LeadFilters): Prisma.CrmLeadWhereInput {
  const and: Prisma.CrmLeadWhereInput[] = [scopeWhere(viewer, f.scope)];
  if (f.trigger) and.push({ trigger: f.trigger });
  if (f.serviceType) and.push({ serviceType: f.serviceType });
  if (f.temperature) and.push({ temperature: f.temperature });
  if (f.assignedToId && isAdmin(viewer)) {
    and.push(f.assignedToId === 'none' ? { assignedToId: null } : { assignedToId: f.assignedToId });
  }
  if (f.from || f.to) and.push({ createdAt: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) } });
  const q = f.search?.trim();
  if (q) {
    and.push({
      OR: [
        { name: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q.replace(/\s+/g, '') } },
        { serviceLabel: { contains: q, mode: 'insensitive' } },
        { city: { contains: q, mode: 'insensitive' } },
        { address: { contains: q, mode: 'insensitive' } },
        ...(/^[0-9a-f]{4,8}$/i.test(q) ? [{ id: { startsWith: q.toLowerCase() } }] : []),
      ],
    });
  }
  return { AND: and };
}

function orderFor(sort: LeadFilters['sort']): Prisma.CrmLeadOrderByWithRelationInput[] {
  switch (sort) {
    case 'priority':
      // HOT is declared first in the enum, and Postgres sorts enums by declaration.
      return [{ temperature: 'asc' }, { score: 'desc' }, { lastActivityAt: 'desc' }];
    case 'newest':
      return [{ createdAt: 'desc' }];
    case 'follow_up':
      return [{ nextFollowUpAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }];
    case 'value':
      return [{ estimatedValue: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }];
    default:
      // Latest activity first: a lead the patient just came back to (viewed
      // the service again, signed in) jumps to the top.
      return [{ lastActivityAt: 'desc' }, { createdAt: 'desc' }];
  }
}

const listSelect = {
  id: true,
  name: true,
  phone: true,
  userId: true,
  user: { select: { patientProfile: { select: { profilePicUrl: true } } } },
  status: true,
  trigger: true,
  serviceType: true,
  serviceLabel: true,
  temperature: true,
  score: true,
  estimatedValue: true,
  scheduledFor: true,
  city: true,
  address: true,
  lastStep: true,
  stepIndex: true,
  stepCount: true,
  failureKind: true,
  failureReason: true,
  attempts: true,
  viewCount: true,
  lastViewedAt: true,
  lastActivityAt: true,
  assignedToId: true,
  assignedTo: { select: { id: true, name: true } },
  firstContactDueAt: true,
  firstContactedAt: true,
  lastContactedAt: true,
  contactAttempts: true,
  nextFollowUpAt: true,
  lostReason: true,
  convertedBookingId: true,
  convertedAt: true,
  convertedValue: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CrmLeadSelect;

type ListRow = Prisma.CrmLeadGetPayload<{ select: typeof listSelect }>;

function present(row: ListRow, now = new Date()) {
  const open = OPEN_STATUSES.includes(row.status);
  const { user, ...lead } = row;
  return {
    ...lead,
    profilePicUrl: user?.patientProfile?.profilePicUrl ?? null,
    estimatedValue: money(row.estimatedValue),
    convertedValue: money(row.convertedValue),
    open,
    slaBreached: open && !row.firstContactedAt && !!row.firstContactDueAt && row.firstContactDueAt < now,
    followUpOverdue: open && !!row.nextFollowUpAt && row.nextFollowUpAt < now,
  };
}

export async function listLeads(viewer: Viewer, f: LeadFilters) {
  const now = new Date();
  const page = Math.max(1, f.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, f.pageSize ?? 20));
  const base = filterWhere(viewer, f);
  const where: Prisma.CrmLeadWhereInput = { AND: [base, tabWhere(f.tab ?? 'open', now)] };

  const tabs = ['open', 'new', 'contacted', 'interested', 'due', 'overdue', 'converted', 'lost', 'all'] as const;
  const [items, total, ...tabCounts] = await Promise.all([
    prisma.crmLead.findMany({ where, select: listSelect, orderBy: orderFor(f.sort), skip: (page - 1) * pageSize, take: pageSize }),
    prisma.crmLead.count({ where }),
    ...tabs.map((t) => prisma.crmLead.count({ where: { AND: [base, tabWhere(t, now)] } })),
  ]);

  // Counts for the scope switcher, independent of the other filters.
  const [mine, unassigned] = await Promise.all([
    prisma.crmLead.count({ where: { assignedToId: viewer.id, status: { in: OPEN_STATUSES } } }),
    prisma.crmLead.count({ where: { assignedToId: null, status: { in: OPEN_STATUSES } } }),
  ]);

  return {
    items: items.map((r) => present(r, now)),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    counts: {
      ...Object.fromEntries(tabs.map((t, i) => [t, tabCounts[i]])),
      mineOpen: mine,
      unassignedOpen: unassigned,
    },
  };
}

// ─── Detail ──────────────────────────────────────────────────────────────────

export async function getLead(viewer: Viewer, id: string) {
  const lead = await prisma.crmLead.findUnique({
    where: { id },
    select: {
      ...listSelect,
      email: true,
      notes: true,
      source: true,
      userId: true,
      lat: true,
      lng: true,
      details: true,
      sourceBookingId: true,
      closedAt: true,
      assignedAt: true,
      user: { select: { id: true, name: true, phone: true, email: true, createdAt: true, lastActiveAt: true, status: true, patientProfile: { select: { profilePicUrl: true } } } },
      activities: {
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { id: true, type: true, outcome: true, note: true, meta: true, createdAt: true, actor: { select: { id: true, name: true } } },
      },
    },
  });
  if (!lead) throw new NotFoundError('Lead not found.');
  assertCanSee(viewer, lead);

  const userId = lead.userId;
  const [bookings, bookingStats, journey, otherLeads, sourceBooking, convertedBooking] = await Promise.all([
    userId
      ? prisma.serviceBooking.findMany({
          where: { patient: { userId } },
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: { id: true, bookingNumber: true, serviceType: true, status: true, amount: true, paymentMethod: true, isPaid: true, scheduledAt: true, createdAt: true },
        })
      : [],
    userId
      ? prisma.serviceBooking.aggregate({
          where: { patient: { userId }, status: 'COMPLETED' },
          _count: { _all: true },
          _sum: { amount: true },
        })
      : null,
    userId
      ? prisma.checkoutIntent.findMany({
          where: { userId, createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } },
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: {
            id: true,
            serviceType: true,
            serviceLabel: true,
            flow: true,
            step: true,
            stepIndex: true,
            stepCount: true,
            amount: true,
            scheduledFor: true,
            status: true,
            failureReason: true,
            failureKind: true,
            bookingId: true,
            leadId: true,
            createdAt: true,
            lastSeenAt: true,
          },
        })
      : [],
    userId
      ? prisma.crmLead.findMany({
          where: { userId, id: { not: id } },
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: { id: true, status: true, trigger: true, serviceLabel: true, createdAt: true },
        })
      : [],
    lead.sourceBookingId
      ? prisma.serviceBooking.findUnique({
          where: { id: lead.sourceBookingId },
          select: { id: true, bookingNumber: true, serviceType: true, status: true, amount: true, scheduledAt: true, createdAt: true },
        })
      : null,
    lead.convertedBookingId
      ? prisma.serviceBooking.findUnique({
          where: { id: lead.convertedBookingId },
          select: { id: true, bookingNumber: true, serviceType: true, status: true, amount: true, scheduledAt: true, createdAt: true },
        })
      : null,
  ]);

  const totalBookings = userId ? await prisma.serviceBooking.count({ where: { patient: { userId } } }) : 0;

  const { activities, user, ...rest } = lead;
  const patient = user
    ? (({ patientProfile, ...details }) => ({ ...details, profilePicUrl: patientProfile?.profilePicUrl ?? null }))(user)
    : null;
  return {
    lead: { ...present({ ...rest, user: user ? { patientProfile: user.patientProfile } : null } as ListRow), email: lead.email, notes: lead.notes, source: lead.source, userId, lat: lead.lat, lng: lead.lng, details: lead.details, sourceBookingId: lead.sourceBookingId, closedAt: lead.closedAt, assignedAt: lead.assignedAt },
    patient: patient
      ? {
          ...patient,
          totalBookings,
          completedBookings: bookingStats?._count._all ?? 0,
          lifetimeValue: money(bookingStats?._sum.amount ?? 0),
        }
      : null,
    bookings: bookings.map((b) => ({ ...b, amount: money(b.amount), label: SERVICE_LABEL[b.serviceType] })),
    journey: journey.map((j) => ({ ...j, amount: money(j.amount), label: j.serviceLabel ?? SERVICE_LABEL[j.serviceType] })),
    otherLeads,
    sourceBooking: sourceBooking ? { ...sourceBooking, amount: money(sourceBooking.amount), label: SERVICE_LABEL[sourceBooking.serviceType] } : null,
    convertedBooking: convertedBooking ? { ...convertedBooking, amount: money(convertedBooking.amount), label: SERVICE_LABEL[convertedBooking.serviceType] } : null,
    activities,
    permissions: {
      canWork: isAdmin(viewer) || lead.assignedToId === viewer.id,
      canClaim: !lead.assignedToId && OPEN_STATUSES.includes(lead.status),
      canAssign: isAdmin(viewer),
    },
    lostReasons: LOST_REASONS,
  };
}

// ─── Working a lead ──────────────────────────────────────────────────────────

export async function updateLead(
  viewer: Viewer,
  id: string,
  patch: {
    status?: 'NEW' | 'CONTACTED' | 'INTERESTED' | 'CONVERTED' | 'LOST';
    lostReason?: string;
    note?: string;
    nextFollowUpAt?: Date | null;
    temperature?: LeadTemperature;
    convertedBookingId?: string;
  },
) {
  const lead = await prisma.crmLead.findUnique({ where: { id } });
  if (!lead) throw new NotFoundError('Lead not found.');
  assertCanWork(viewer, lead);

  const now = new Date();
  const data: Prisma.CrmLeadUpdateInput = {};
  const activities: Prisma.CrmLeadActivityCreateWithoutLeadInput[] = [];
  const actor = { connect: { id: viewer.id } };

  if (patch.status && patch.status !== lead.status) {
    const wasOpen = OPEN_STATUSES.includes(lead.status);
    const willBeOpen = OPEN_STATUSES.includes(patch.status);

    if (patch.status === 'LOST') {
      if (!patch.lostReason?.trim()) throw new BadRequestError('Say why the lead was lost.');
      Object.assign(data, { status: 'LOST', lostReason: patch.lostReason.trim(), closedAt: now, openKey: null, nextFollowUpAt: null });
    } else if (patch.status === 'CONVERTED') {
      let value: number | null = null;
      if (patch.convertedBookingId) {
        const booking = await prisma.serviceBooking.findUnique({
          where: { id: patch.convertedBookingId },
          select: { id: true, amount: true, patient: { select: { userId: true } } },
        });
        if (!booking) throw new BadRequestError('That booking does not exist.');
        if (lead.userId && booking.patient?.userId !== lead.userId) {
          throw new BadRequestError('That booking belongs to a different patient.');
        }
        value = Number(booking.amount);
      }
      Object.assign(data, {
        status: 'CONVERTED',
        convertedBookingId: patch.convertedBookingId ?? null,
        convertedAt: now,
        convertedValue: value,
        closedAt: now,
        openKey: null,
        lostReason: null,
        nextFollowUpAt: null,
      });
    } else {
      Object.assign(data, { status: patch.status });
      if (!wasOpen && willBeOpen) {
        // Reopening: take the open slot back, if nothing else has it.
        const key = lead.userId ? openKeyFor(lead.userId, lead.serviceType, lead.serviceLabel) : null;
        Object.assign(data, { openKey: key, closedAt: null, lostReason: null, convertedAt: null, convertedBookingId: null, convertedValue: null });
      }
    }
    activities.push({
      type: patch.status === 'CONVERTED' ? LeadActivityType.CONVERTED : LeadActivityType.STATUS,
      actor,
      note:
        patch.status === 'LOST'
          ? `Marked lost: ${patch.lostReason?.trim()}.${patch.note ? ` ${patch.note}` : ''}`
          : `Status changed from ${lead.status.toLowerCase()} to ${patch.status.toLowerCase()}.${patch.note ? ` ${patch.note}` : ''}`,
      meta: { from: lead.status, to: patch.status } as Prisma.InputJsonValue,
    });
  }

  if (patch.nextFollowUpAt !== undefined) {
    const same = (lead.nextFollowUpAt?.getTime() ?? null) === (patch.nextFollowUpAt?.getTime() ?? null);
    if (!same) {
      data.nextFollowUpAt = patch.nextFollowUpAt;
      activities.push({
        type: LeadActivityType.FOLLOW_UP,
        actor,
        note: patch.nextFollowUpAt
          ? `Follow-up set for ${patch.nextFollowUpAt.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })}.`
          : 'Follow-up cleared.',
      });
    }
  }

  if (patch.temperature && patch.temperature !== lead.temperature) {
    data.temperature = patch.temperature;
    activities.push({ type: LeadActivityType.NOTE, actor, note: `Marked ${patch.temperature.toLowerCase()}.` });
  }

  if (patch.note && !patch.status) {
    activities.push({ type: LeadActivityType.NOTE, actor, note: patch.note });
  }

  if (activities.length === 0) return getLead(viewer, id);

  try {
    await prisma.crmLead.update({ where: { id }, data: { ...data, activities: { create: activities } } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new BadRequestError('This patient already has an open lead for this service. Work that one instead.');
    }
    throw err;
  }
  return getLead(viewer, id);
}

/**
 * Logs an attempt to reach the lead. The outcome moves the lead along on its
 * own: a conversation marks it contacted, "not interested" or a wrong number
 * closes it, and too many unanswered calls closes it as unreachable.
 */
export async function logActivity(
  viewer: Viewer,
  id: string,
  input: {
    type: 'CALL' | 'WHATSAPP' | 'SMS' | 'EMAIL' | 'NOTE';
    outcome?: LeadCallOutcome;
    note?: string;
    nextFollowUpAt?: Date | null;
  },
) {
  const lead = await prisma.crmLead.findUnique({ where: { id } });
  if (!lead) throw new NotFoundError('Lead not found.');
  assertCanWork(viewer, lead);
  if (input.type === 'CALL' && !input.outcome) throw new BadRequestError('Choose how the call went.');

  const settings = await getLeadSettings();
  const now = new Date();
  const outreach = input.type !== 'NOTE';
  const open = OPEN_STATUSES.includes(lead.status);
  const data: Prisma.CrmLeadUpdateInput = {};
  const followUps: Prisma.CrmLeadActivityCreateWithoutLeadInput[] = [];

  if (outreach) {
    data.lastContactedAt = now;
    if (!lead.firstContactedAt) data.firstContactedAt = now;
  }

  const unanswered = input.type === 'CALL' && input.outcome && UNANSWERED.includes(input.outcome);
  if (unanswered) data.contactAttempts = { increment: 1 };

  if (open) {
    if (input.outcome === LeadCallOutcome.NOT_INTERESTED || input.outcome === LeadCallOutcome.WRONG_NUMBER) {
      const reason = input.outcome === LeadCallOutcome.NOT_INTERESTED ? 'Not interested' : 'Wrong number';
      Object.assign(data, { status: 'LOST', lostReason: reason, closedAt: now, openKey: null, nextFollowUpAt: null });
      followUps.push({ type: LeadActivityType.STATUS, note: `Closed as lost: ${reason}.`, meta: { from: lead.status, to: 'LOST' } as Prisma.InputJsonValue });
    } else if (outreach && lead.status === 'NEW' && !unanswered) {
      data.status = 'CONTACTED';
      followUps.push({ type: LeadActivityType.STATUS, note: 'Marked contacted.', meta: { from: 'NEW', to: 'CONTACTED' } as Prisma.InputJsonValue });
    } else if (
      unanswered &&
      settings.maxContactAttempts > 0 &&
      lead.contactAttempts + 1 >= settings.maxContactAttempts &&
      // Still NEW means no call has ever got through: any answered outreach
      // moves a lead to CONTACTED.
      lead.status === 'NEW'
    ) {
      Object.assign(data, { status: 'LOST', lostReason: 'Unreachable', closedAt: now, openKey: null, nextFollowUpAt: null });
      followUps.push({
        type: LeadActivityType.SYSTEM,
        note: `Closed as unreachable after ${settings.maxContactAttempts} unanswered calls.`,
        meta: { from: lead.status, to: 'LOST' } as Prisma.InputJsonValue,
      });
    }
  }

  const closing = (data as { status?: string }).status === 'LOST';
  if (input.nextFollowUpAt !== undefined && !closing) {
    data.nextFollowUpAt = input.nextFollowUpAt;
    if (input.nextFollowUpAt) {
      followUps.push({
        type: LeadActivityType.FOLLOW_UP,
        note: `Follow-up set for ${input.nextFollowUpAt.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })}.`,
      });
    }
  }

  const actor = { connect: { id: viewer.id } };
  await prisma.crmLead.update({
    where: { id },
    data: {
      ...data,
      activities: {
        create: [
          { type: LeadActivityType[input.type], outcome: input.outcome ?? null, note: input.note?.trim() || null, actor },
          ...followUps.map((f) => ({ ...f, actor })),
        ],
      },
    },
  });
  return getLead(viewer, id);
}

export async function claimLead(viewer: Viewer, id: string) {
  const result = await prisma.crmLead.updateMany({
    where: { id, assignedToId: null, status: { in: OPEN_STATUSES } },
    data: { assignedToId: viewer.id, assignedAt: new Date() },
  });
  if (result.count === 0) throw new BadRequestError('Someone else already has this lead.');
  const me = await prisma.user.findUnique({ where: { id: viewer.id }, select: { name: true } });
  await prisma.crmLeadActivity.create({
    data: { leadId: id, type: LeadActivityType.ASSIGNED, actorId: viewer.id, note: `Claimed by ${me?.name ?? 'an agent'}.`, meta: { assignedToId: viewer.id } },
  });
  return getLead(viewer, id);
}

async function assertAssignable(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, status: true } });
  if (!user || user.status !== 'ACTIVE' || (user.role !== Role.SUPPORT_AGENT && user.role !== Role.ADMIN)) {
    throw new BadRequestError('Leads can only be assigned to active support agents or admins.');
  }
}

export async function assignLeads(viewer: Viewer, ids: string[], userId: string | null) {
  if (!isAdmin(viewer)) throw new ForbiddenError('Only admins can reassign leads.');
  if (userId) await assertAssignable(userId);
  const unique = [...new Set(ids)];
  const existing = await prisma.crmLead.findMany({ where: { id: { in: unique } }, select: { id: true, assignedToId: true } });
  let changed = 0;
  for (const lead of existing) {
    if (lead.assignedToId === userId) continue;
    await assignLead(lead.id, userId, viewer.id, userId ? 'Assigned' : 'Unassigned');
    changed++;
  }
  return { updated: changed };
}

// ─── Agents & settings ───────────────────────────────────────────────────────

export async function listAssignees() {
  const [agents, admins, loads, converted] = await Promise.all([
    prisma.supportAgentProfile.findMany({
      include: { user: { select: { id: true, name: true, status: true } } },
    }),
    prisma.user.findMany({ where: { role: Role.ADMIN, status: 'ACTIVE' }, select: { id: true, name: true } }),
    prisma.crmLead.groupBy({ by: ['assignedToId'], where: { status: { in: OPEN_STATUSES }, assignedToId: { not: null } }, _count: { _all: true } }),
    prisma.crmLead.groupBy({
      by: ['assignedToId'],
      where: { status: 'CONVERTED', convertedAt: { gte: new Date(Date.now() - 30 * 86_400_000) }, assignedToId: { not: null } },
      _count: { _all: true },
    }),
  ]);
  const loadBy = new Map(loads.map((l) => [l.assignedToId!, l._count._all]));
  const convertedBy = new Map(converted.map((l) => [l.assignedToId!, l._count._all]));
  return [
    ...agents
      .filter((a) => a.user?.status === 'ACTIVE')
      .map((a) => ({
        id: a.userId,
        name: a.user!.name,
        role: 'SUPPORT_AGENT',
        isOnline: a.isOnline,
        acceptingNew: a.acceptingNew,
        openLeads: loadBy.get(a.userId) ?? 0,
        converted30d: convertedBy.get(a.userId) ?? 0,
      })),
    ...admins.map((a) => ({
      id: a.id,
      name: a.name,
      role: 'ADMIN',
      isOnline: null,
      acceptingNew: false,
      openLeads: loadBy.get(a.id) ?? 0,
      converted30d: convertedBy.get(a.id) ?? 0,
    })),
  ];
}

export async function updateSettings(patch: Prisma.LeadSettingsUpdateInput) {
  await getLeadSettings();
  return prisma.leadSettings.update({ where: { id: '1' }, data: patch });
}

export const runCaptureNow = runLeadSweeps;

// ─── Dashboard ───────────────────────────────────────────────────────────────

/** A lead counts as "new" for this many hours after it was captured. */
export const NEW_LEAD_WINDOW_HOURS = 24;

/**
 * Lead totals for the sidebar counter and the overview: every lead ever
 * captured, how many of those converted, and how many arrived in the last
 * NEW_LEAD_WINDOW_HOURS. Counted over the leads this viewer can see, so a
 * support agent's badge matches their own list.
 */
export async function leadCounts(viewer: Viewer, now: Date = new Date()) {
  const visible = scopeWhere(viewer, 'all');
  const since = new Date(now.getTime() - NEW_LEAD_WINDOW_HOURS * 3_600_000);
  const [lifetime, lifetimeConverted, last24h] = await Promise.all([
    prisma.crmLead.count({ where: visible }),
    prisma.crmLead.count({ where: { AND: [visible, { status: 'CONVERTED' }] } }),
    prisma.crmLead.count({ where: { AND: [visible, { createdAt: { gte: since } }] } }),
  ]);
  return { lifetime, lifetimeConverted, last24h, windowHours: NEW_LEAD_WINDOW_HOURS, since };
}

export async function dashboard(days: number) {
  const now = new Date();
  const since = new Date(now.getTime() - days * 86_400_000);
  const captured: Prisma.CrmLeadWhereInput = { createdAt: { gte: since }, trigger: { not: LeadTrigger.MANUAL } };

  const [
    capturedCount,
    convertedFromCaptured,
    convertedInPeriod,
    openNow,
    unassignedNow,
    overdueNow,
    byTriggerAll,
    byTriggerConverted,
    byServiceAll,
    byServiceConverted,
    byStatus,
    lostReasons,
    contactedStats,
    intentStats,
    dropOff,
    trend,
    agents,
    assignees,
  ] = await Promise.all([
    prisma.crmLead.count({ where: captured }),
    prisma.crmLead.count({ where: { ...captured, status: 'CONVERTED' } }),
    prisma.crmLead.aggregate({ where: { status: 'CONVERTED', convertedAt: { gte: since } }, _count: { _all: true }, _sum: { convertedValue: true } }),
    prisma.crmLead.count({ where: { status: { in: OPEN_STATUSES } } }),
    prisma.crmLead.count({ where: { status: { in: OPEN_STATUSES }, assignedToId: null } }),
    prisma.crmLead.count({ where: tabWhere('overdue', now) }),
    prisma.crmLead.groupBy({ by: ['trigger'], where: captured, _count: { _all: true }, _sum: { estimatedValue: true } }),
    prisma.crmLead.groupBy({ by: ['trigger'], where: { ...captured, status: 'CONVERTED' }, _count: { _all: true }, _sum: { convertedValue: true } }),
    prisma.crmLead.groupBy({ by: ['serviceType'], where: captured, _count: { _all: true }, _sum: { estimatedValue: true } }),
    prisma.crmLead.groupBy({ by: ['serviceType'], where: { ...captured, status: 'CONVERTED' }, _count: { _all: true }, _sum: { convertedValue: true } }),
    prisma.crmLead.groupBy({ by: ['status'], where: captured, _count: { _all: true } }),
    prisma.crmLead.groupBy({ by: ['lostReason'], where: { ...captured, status: 'LOST' }, _count: { _all: true } }),
    prisma.$queryRaw<Array<{ contacted: bigint; within_sla: bigint; avg_minutes: number | null }>>`
      SELECT COUNT(*)::bigint AS contacted,
             COUNT(*) FILTER (WHERE "firstContactedAt" <= "firstContactDueAt")::bigint AS within_sla,
             AVG(EXTRACT(EPOCH FROM ("firstContactedAt" - "createdAt")) / 60)::float AS avg_minutes
      FROM crm_leads
      WHERE "createdAt" >= ${since} AND "firstContactedAt" IS NOT NULL AND trigger <> 'MANUAL'`,
    prisma.checkoutIntent.groupBy({ by: ['status'], where: { createdAt: { gte: since }, OR: [{ stepIndex: { gte: 2 } }, { failedAt: { not: null } }] }, _count: { _all: true } }),
    prisma.checkoutIntent.groupBy({
      by: ['serviceType', 'step', 'stepIndex', 'stepCount'],
      where: { createdAt: { gte: since }, status: CheckoutIntentStatus.ABANDONED },
      _count: { _all: true },
      orderBy: { _count: { id: 'desc' } },
      take: 12,
    }),
    prisma.$queryRaw<Array<{ day: Date; captured: bigint; converted: bigint }>>`
      SELECT d.day,
             COALESCE(c.n, 0)::bigint AS captured,
             COALESCE(v.n, 0)::bigint AS converted
      FROM generate_series(date_trunc('day', ${since}::timestamp), date_trunc('day', ${now}::timestamp), interval '1 day') AS d(day)
      LEFT JOIN (SELECT date_trunc('day', "createdAt") AS day, COUNT(*) AS n FROM crm_leads WHERE "createdAt" >= ${since} AND trigger <> 'MANUAL' GROUP BY 1) c ON c.day = d.day
      LEFT JOIN (SELECT date_trunc('day', "convertedAt") AS day, COUNT(*) AS n FROM crm_leads WHERE "convertedAt" >= ${since} GROUP BY 1) v ON v.day = d.day
      ORDER BY d.day`,
    prisma.$queryRaw<Array<{ user_id: string; assigned: bigint; contacted: bigint; converted: bigint; lost: bigint; value: number | null; avg_minutes: number | null }>>`
      SELECT "assignedToId" AS user_id,
             COUNT(*)::bigint AS assigned,
             COUNT(*) FILTER (WHERE "firstContactedAt" IS NOT NULL)::bigint AS contacted,
             COUNT(*) FILTER (WHERE status = 'CONVERTED')::bigint AS converted,
             COUNT(*) FILTER (WHERE status = 'LOST')::bigint AS lost,
             SUM("convertedValue")::float AS value,
             AVG(EXTRACT(EPOCH FROM ("firstContactedAt" - "createdAt")) / 60)::float AS avg_minutes
      FROM crm_leads
      WHERE "createdAt" >= ${since} AND "assignedToId" IS NOT NULL
      GROUP BY "assignedToId"`,
    prisma.user.findMany({ where: { role: { in: [Role.SUPPORT_AGENT, Role.ADMIN] } }, select: { id: true, name: true } }),
  ]);

  const nameBy = new Map(assignees.map((u) => [u.id, u.name]));
  const convertedTrigger = new Map(byTriggerConverted.map((r) => [r.trigger, r]));
  const convertedService = new Map(byServiceConverted.map((r) => [r.serviceType, r]));
  const contacted = contactedStats[0];
  const intentBy = Object.fromEntries(intentStats.map((r) => [r.status, r._count._all]));
  const started = Object.values(intentBy).reduce((a, b) => a + b, 0);

  return {
    days,
    since,
    kpis: {
      captured: capturedCount,
      converted: convertedFromCaptured,
      conversionRate: capturedCount ? convertedFromCaptured / capturedCount : 0,
      convertedInPeriod: convertedInPeriod._count._all,
      recoveredValue: money(convertedInPeriod._sum.convertedValue) ?? 0,
      openNow,
      unassignedNow,
      overdueNow,
      contacted: Number(contacted?.contacted ?? 0),
      withinSlaRate: Number(contacted?.contacted ?? 0) ? Number(contacted.within_sla) / Number(contacted.contacted) : null,
      avgFirstResponseMinutes: contacted?.avg_minutes ?? null,
    },
    checkout: {
      started,
      completed: intentBy.COMPLETED ?? 0,
      abandoned: intentBy.ABANDONED ?? 0,
      inProgress: intentBy.ACTIVE ?? 0,
      completionRate: started ? (intentBy.COMPLETED ?? 0) / started : null,
    },
    funnel: Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])),
    byTrigger: byTriggerAll.map((r) => ({
      trigger: r.trigger,
      captured: r._count._all,
      potentialValue: money(r._sum.estimatedValue) ?? 0,
      converted: convertedTrigger.get(r.trigger)?._count._all ?? 0,
      recoveredValue: money(convertedTrigger.get(r.trigger)?._sum.convertedValue) ?? 0,
    })),
    byService: byServiceAll
      .map((r) => ({
        serviceType: r.serviceType,
        label: r.serviceType ? SERVICE_LABEL[r.serviceType] : 'Not chosen yet',
        captured: r._count._all,
        potentialValue: money(r._sum.estimatedValue) ?? 0,
        converted: convertedService.get(r.serviceType)?._count._all ?? 0,
        recoveredValue: money(convertedService.get(r.serviceType)?._sum.convertedValue) ?? 0,
      }))
      .sort((a, b) => b.captured - a.captured),
    dropOff: dropOff.map((r) => ({
      serviceType: r.serviceType,
      label: SERVICE_LABEL[r.serviceType],
      step: r.step,
      stepIndex: r.stepIndex,
      stepCount: r.stepCount,
      count: r._count._all,
    })),
    lostReasons: lostReasons.map((r) => ({ reason: r.lostReason ?? 'Not given', count: r._count._all })).sort((a, b) => b.count - a.count),
    trend: trend.map((t) => ({ day: t.day, captured: Number(t.captured), converted: Number(t.converted) })),
    agents: agents
      .map((a) => ({
        userId: a.user_id,
        name: nameBy.get(a.user_id) ?? 'Former staff',
        assigned: Number(a.assigned),
        contacted: Number(a.contacted),
        converted: Number(a.converted),
        lost: Number(a.lost),
        recoveredValue: a.value ?? 0,
        conversionRate: Number(a.assigned) ? Number(a.converted) / Number(a.assigned) : 0,
        avgFirstResponseMinutes: a.avg_minutes,
      }))
      .sort((a, b) => b.converted - a.converted || b.assigned - a.assigned),
  };
}

// ─── Export ──────────────────────────────────────────────────────────────────

const csvCell = (value: unknown) => {
  let s = value == null ? '' : value instanceof Date ? value.toISOString() : String(value);
  // A cell starting with = + - @ is run as a formula by spreadsheet apps.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

export async function exportLeads(viewer: Viewer, f: LeadFilters) {
  const now = new Date();
  const where: Prisma.CrmLeadWhereInput = { AND: [filterWhere(viewer, f), tabWhere(f.tab ?? 'all', now)] };
  const rows = await prisma.crmLead.findMany({ where, select: listSelect, orderBy: orderFor(f.sort), take: 5000 });
  const header = [
    'Lead ID', 'Created', 'Name', 'Phone', 'Status', 'Temperature', 'Score', 'Trigger', 'Service', 'Step reached',
    'Value (INR)', 'Wanted for', 'City', 'Failure', 'Attempts', 'Assigned to', 'First contacted', 'Calls unanswered',
    'Next follow-up', 'Lost reason', 'Converted booking', 'Converted value (INR)',
  ];
  const lines = rows.map((r) =>
    [
      r.id, r.createdAt, r.name, r.phone, r.status, r.temperature, r.score, r.trigger, r.serviceLabel ?? '',
      r.lastStep ? `${r.lastStep}${r.stepIndex && r.stepCount ? ` (${r.stepIndex}/${r.stepCount})` : ''}` : '',
      money(r.estimatedValue), r.scheduledFor, r.city, r.failureReason, r.attempts, r.assignedTo?.name, r.firstContactedAt,
      r.contactAttempts, r.nextFollowUpAt, r.lostReason, r.convertedBookingId, money(r.convertedValue),
    ].map(csvCell).join(','),
  );
  return `﻿${[header.map(csvCell).join(','), ...lines].join('\r\n')}`;
}
