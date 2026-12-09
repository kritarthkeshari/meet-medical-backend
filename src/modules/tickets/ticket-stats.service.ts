import prisma from '../../utils/prisma';
import { Prisma, TicketStatus, TicketPriority } from '@prisma/client';
import { TicketSlaService } from './ticket-sla.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Counts for every enum member, including the ones with no rows. */
function tally<T extends string>(
  rows: Array<{ _count: { _all: number } } & Record<string, any>>,
  key: string,
  members: readonly T[]
): Record<T, number> {
  const out = Object.fromEntries(members.map((m) => [m, 0])) as Record<T, number>;
  for (const row of rows) {
    const value = row[key] as T;
    if (value in out) out[value] = row._count._all;
  }
  return out;
}

const ALL_STATUSES = [
  'OPEN',
  'IN_PROGRESS',
  'WAITING_FOR_USER',
  'RESOLVED',
  'CLOSED',
] as const;
const ALL_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;

export class TicketStatsService {
  /**
   * The overview screen: totals, the status and priority splits, the category
   * bar chart, and a week-over-week trend for each headline number.
   *
   * The trend is computed against the *immediately preceding* window of the
   * same length rather than a fixed week, so a custom date range still gets a
   * comparison that means something.
   */
  static async getOverview(range: { from?: Date; to?: Date } = {}) {
    const rawTo = range.to ?? new Date();
    // Guarantee newly submitted tickets up to current timestamp are included even with slight client/server clock drift
    const to = new Date(Math.max(rawTo.getTime(), Date.now() + 60_000));
    const from = range.from ?? new Date(to.getTime() - 7 * DAY_MS);
    const windowMs = Math.max(DAY_MS, to.getTime() - from.getTime());
    const prevFrom = new Date(from.getTime() - windowMs);

    const inWindow: Prisma.SupportTicketWhereInput = { createdAt: { gte: from, lte: to } };
    const inPrevWindow: Prisma.SupportTicketWhereInput = {
      createdAt: { gte: prevFrom, lt: from },
    };

    const [
      byStatus,
      byPriority,
      byCategory,
      total,
      prevByStatus,
      prevTotal,
      activeStatusRows,
      slaBreached,
      unassigned,
      resolvedAgg,
      ratingAgg,
    ] = await Promise.all([
      prisma.supportTicket.groupBy({ by: ['status'], where: inWindow, _count: { _all: true } }),
      prisma.supportTicket.groupBy({ by: ['priority'], where: inWindow, _count: { _all: true } }),
      prisma.supportTicket.groupBy({ by: ['categoryId'], where: inWindow, _count: { _all: true } }),
      prisma.supportTicket.count({ where: inWindow }),
      prisma.supportTicket.groupBy({ by: ['status'], where: inPrevWindow, _count: { _all: true } }),
      prisma.supportTicket.count({ where: inPrevWindow }),
      prisma.supportTicket.groupBy({
        by: ['status'],
        where: { status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_FOR_USER'] } },
        _count: { _all: true },
      }),
      prisma.supportTicket.count({
        where: { slaBreached: true, status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_FOR_USER'] } },
      }),
      prisma.supportTicket.count({
        where: { assignedToUserId: null, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      }),
      prisma.supportTicket.findMany({
        where: { ...inWindow, resolvedAt: { not: null } },
        select: { createdAt: true, resolvedAt: true, firstResponseAt: true },
      }),
      prisma.supportTicket.aggregate({
        where: { ...inWindow, rating: { not: null } },
        _avg: { rating: true },
        _count: { rating: true },
      }),
    ]);

    const windowStatuses = tally(byStatus, 'status', ALL_STATUSES);
    const activeStatuses = tally(activeStatusRows, 'status', ALL_STATUSES);
    const prevStatuses = tally(prevByStatus, 'status', ALL_STATUSES);
    const priorities = tally(byPriority, 'priority', ALL_PRIORITIES);

    // Combine active statuses (for open queues) with window statuses (for resolved/closed)
    const statuses = {
      OPEN: activeStatuses.OPEN,
      IN_PROGRESS: activeStatuses.IN_PROGRESS,
      WAITING_FOR_USER: activeStatuses.WAITING_FOR_USER,
      RESOLVED: windowStatuses.RESOLVED,
      CLOSED: windowStatuses.CLOSED,
    };

    // Resolve the category names in one go rather than per bar.
    const categoryIds = byCategory.map((c) => c.categoryId).filter(Boolean) as string[];
    const categoryRows = categoryIds.length
      ? await prisma.ticketCategoryConfig.findMany({
          where: { id: { in: categoryIds } },
          select: { id: true, name: true, color: true },
        })
      : [];
    const categoryById = new Map(categoryRows.map((c) => [c.id, c]));

    const categories = byCategory
      .map((row) => ({
        categoryId: row.categoryId,
        name: row.categoryId
          ? (categoryById.get(row.categoryId)?.name ?? 'Unknown')
          : 'Uncategorised',
        color: row.categoryId ? (categoryById.get(row.categoryId)?.color ?? null) : null,
        count: row._count._all,
      }))
      .sort((a, b) => b.count - a.count);

    const durations = resolvedAgg
      .filter((t) => t.resolvedAt)
      .map((t) => t.resolvedAt!.getTime() - t.createdAt.getTime());
    const responses = resolvedAgg
      .filter((t) => t.firstResponseAt)
      .map((t) => t.firstResponseAt!.getTime() - t.createdAt.getTime());

    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

    /** Percent change, guarding the "was zero" case that would divide by 0. */
    const trend = (now: number, before: number) => {
      if (before === 0) return now === 0 ? 0 : 100;
      return Math.round(((now - before) / before) * 100);
    };

    return {
      range: { from, to },
      totals: {
        all: total,
        open: statuses.OPEN,
        inProgress: statuses.IN_PROGRESS,
        waitingForUser: statuses.WAITING_FOR_USER,
        resolved: statuses.RESOLVED,
        closed: statuses.CLOSED,
        unassigned,
        slaBreached,
      },
      trends: {
        all: trend(total, prevTotal),
        open: trend(statuses.OPEN, prevStatuses.OPEN),
        inProgress: trend(statuses.IN_PROGRESS, prevStatuses.IN_PROGRESS),
        waitingForUser: trend(statuses.WAITING_FOR_USER, prevStatuses.WAITING_FOR_USER),
        resolved: trend(statuses.RESOLVED, prevStatuses.RESOLVED),
        closed: trend(statuses.CLOSED, prevStatuses.CLOSED),
      },
      byStatus: ALL_STATUSES.map((s) => ({
        status: s,
        count: statuses[s],
        percent: total ? Math.round((statuses[s] / total) * 100) : 0,
      })),
      byPriority: ALL_PRIORITIES.map((p) => ({
        priority: p,
        count: priorities[p],
        percent: total ? Math.round((priorities[p] / total) * 100) : 0,
      })),
      byCategory: categories,
      performance: {
        avgResolutionMs: Math.round(avg(durations)),
        avgFirstResponseMs: Math.round(avg(responses)),
        resolvedCount: durations.length,
        satisfactionAvg: ratingAgg._avg.rating ? Number(ratingAgg._avg.rating.toFixed(2)) : null,
        satisfactionCount: ratingAgg._count.rating,
      },
    };
  }

  /** Recent activity for the overview's bottom table. */
  static async getRecentTickets(limit = 5) {
    return prisma.supportTicket.findMany({
      orderBy: { updatedAt: 'desc' },
      take: Math.min(50, limit),
      include: {
        user: { select: { id: true, name: true, phone: true } },
        assignedTo: { select: { id: true, name: true } },
        categoryRef: { select: { id: true, name: true, color: true } },
      },
    });
  }

  /**
   * One agent's dashboard: their queue counts, today's throughput, and the
   * SLA-critical tickets they should look at next.
   */
  static async getAgentDashboard(agentUserId: string) {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const mine: Prisma.SupportTicketWhereInput = { assignedToUserId: agentUserId };

    // Every figure here is scoped to this one agent. The desk-wide unassigned
    // count deliberately is not returned: an agent sees only what is assigned
    // to them, and a total would leak the queue volume behind that.
    const [byStatus, resolvedToday, slaBreaches, resolvedTodayRows, ratingAgg] =
      await Promise.all([
        prisma.supportTicket.groupBy({ by: ['status'], where: mine, _count: { _all: true } }),
        prisma.supportTicket.count({
          where: { ...mine, status: 'RESOLVED', resolvedAt: { gte: startOfDay } },
        }),
        prisma.supportTicket.count({
          where: { ...mine, slaBreached: true, status: { in: ['OPEN', 'IN_PROGRESS'] } },
        }),
        prisma.supportTicket.findMany({
          where: { ...mine, resolvedAt: { gte: startOfDay } },
          select: { createdAt: true, resolvedAt: true, firstResponseAt: true },
        }),
        prisma.supportTicket.aggregate({
          where: { ...mine, rating: { not: null } },
          _avg: { rating: true },
          _count: { rating: true },
        }),
      ]);

    const statuses = tally(byStatus, 'status', ALL_STATUSES);

    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const resolutionMs = avg(
      resolvedTodayRows.filter((r) => r.resolvedAt).map((r) => r.resolvedAt!.getTime() - r.createdAt.getTime())
    );
    const firstResponseMs = avg(
      resolvedTodayRows
        .filter((r) => r.firstResponseAt)
        .map((r) => r.firstResponseAt!.getTime() - r.createdAt.getTime())
    );

    // What to work on next: soonest deadline first, breaches at the top.
    const upcoming = await prisma.supportTicket.findMany({
      where: {
        ...mine,
        status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_FOR_USER'] },
        slaDueAt: { not: null },
      },
      orderBy: [{ slaBreached: 'desc' }, { slaDueAt: 'asc' }],
      take: 5,
      select: {
        id: true,
        ticketNumber: true,
        subject: true,
        priority: true,
        status: true,
        slaDueAt: true,
        slaBreached: true,
      },
    });

    return {
      counts: {
        assigned: Object.values(statuses).reduce((a, b) => a + b, 0),
        open: statuses.OPEN,
        inProgress: statuses.IN_PROGRESS,
        waitingForUser: statuses.WAITING_FOR_USER,
        resolved: statuses.RESOLVED,
        closed: statuses.CLOSED,
        resolvedToday,
        slaBreaches,
      },
      performance: {
        resolvedToday,
        avgResolutionMs: Math.round(resolutionMs),
        avgFirstResponseMs: Math.round(firstResponseMs),
        satisfactionAvg: ratingAgg._avg.rating ? Number(ratingAgg._avg.rating.toFixed(2)) : null,
        satisfactionCount: ratingAgg._count.rating,
      },
      reminders: upcoming.map((t) => ({
        ...t,
        remainingMs: TicketSlaService.remainingMs(t.slaDueAt),
      })),
    };
  }

  /**
   * Everything an admin needs to judge one agent: who they are (contact
   * details, account status, last seen), how they perform lifetime and over
   * the last 30 days, a 14-day activity curve, and their latest actions on
   * tickets from the audit trail.
   */
  static async getAgentActivity(agentUserId: string, options: { activityLimit?: number } = {}) {
    const profile = await prisma.supportAgentProfile.findUnique({
      where: { userId: agentUserId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            status: true,
            role: true,
            lastActiveAt: true,
            createdAt: true,
          },
        },
      },
    });
    if (!profile) return null;

    const now = new Date();
    const last30 = new Date(now.getTime() - 30 * DAY_MS);
    const activityFrom = new Date(now.getTime() - 13 * DAY_MS);
    activityFrom.setHours(0, 0, 0, 0);

    const summarize = async (scope: Prisma.SupportTicketWhereInput) => {
      const [assigned, resolved, breached, rows, ratingAgg] = await Promise.all([
        prisma.supportTicket.count({ where: scope }),
        prisma.supportTicket.count({ where: { ...scope, status: { in: ['RESOLVED', 'CLOSED'] } } }),
        prisma.supportTicket.count({ where: { ...scope, slaBreached: true } }),
        prisma.supportTicket.findMany({
          where: { ...scope, OR: [{ resolvedAt: { not: null } }, { firstResponseAt: { not: null } }] },
          select: { createdAt: true, resolvedAt: true, firstResponseAt: true },
        }),
        prisma.supportTicket.aggregate({
          where: { ...scope, rating: { not: null } },
          _avg: { rating: true },
          _count: { rating: true },
        }),
      ]);
      const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
      return {
        assigned,
        resolved,
        breached,
        resolutionRate: assigned ? Math.round((resolved / assigned) * 100) : 0,
        slaComplianceRate: assigned ? Math.round(((assigned - breached) / assigned) * 100) : 100,
        avgResolutionMs: Math.round(
          avg(rows.filter((r) => r.resolvedAt).map((r) => r.resolvedAt!.getTime() - r.createdAt.getTime()))
        ),
        avgFirstResponseMs: Math.round(
          avg(rows.filter((r) => r.firstResponseAt).map((r) => r.firstResponseAt!.getTime() - r.createdAt.getTime()))
        ),
        satisfactionAvg: ratingAgg._avg.rating ? Number(ratingAgg._avg.rating.toFixed(2)) : null,
        satisfactionCount: ratingAgg._count.rating,
      };
    };

    const mine: Prisma.SupportTicketWhereInput = { assignedToUserId: agentUserId };

    const [
      dashboard,
      lifetime,
      recent30,
      repliesSent,
      notesAdded,
      replies30,
      windowEvents,
      recentEvents,
      lastEvent,
    ] = await Promise.all([
      TicketStatsService.getAgentDashboard(agentUserId),
      summarize(mine),
      summarize({ ...mine, createdAt: { gte: last30, lte: now } }),
      prisma.ticketMessage.count({ where: { senderUserId: agentUserId, kind: 'REPLY', isDeleted: false } }),
      prisma.ticketMessage.count({
        where: { senderUserId: agentUserId, kind: 'INTERNAL_NOTE', isDeleted: false },
      }),
      prisma.ticketMessage.count({
        where: { senderUserId: agentUserId, kind: 'REPLY', isDeleted: false, createdAt: { gte: last30 } },
      }),
      prisma.ticketEvent.findMany({
        where: { actorUserId: agentUserId, createdAt: { gte: activityFrom } },
        select: { createdAt: true, type: true },
      }),
      prisma.ticketEvent.findMany({
        where: { actorUserId: agentUserId },
        orderBy: { createdAt: 'desc' },
        take: Math.min(Math.max(options.activityLimit ?? 30, 1), 100),
        select: {
          id: true,
          type: true,
          fromValue: true,
          toValue: true,
          note: true,
          createdAt: true,
          ticket: { select: { id: true, ticketNumber: true, subject: true, status: true } },
        },
      }),
      prisma.ticketEvent.findFirst({
        where: { actorUserId: agentUserId },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
    ]);

    // One bucket per local calendar day, oldest first, zero-filled.
    const dayKey = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const daily = new Map<string, { date: string; actions: number; resolved: number }>();
    for (let i = 0; i < 14; i++) {
      const d = new Date(activityFrom.getTime() + i * DAY_MS);
      daily.set(dayKey(d), { date: dayKey(d), actions: 0, resolved: 0 });
    }
    for (const e of windowEvents) {
      const bucket = daily.get(dayKey(e.createdAt));
      if (!bucket) continue;
      bucket.actions += 1;
      if (e.type === 'RESOLVED') bucket.resolved += 1;
    }

    const categories = profile.categoryIds.length
      ? await prisma.ticketCategoryConfig.findMany({
          where: { id: { in: profile.categoryIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(categories.map((c) => [c.id, c.name]));

    return {
      profile: {
        ...profile,
        openTickets: dashboard.counts.open + dashboard.counts.inProgress + dashboard.counts.waitingForUser,
        categories: profile.categoryIds.map((id) => ({ id, name: nameById.get(id) ?? 'Unknown' })),
        lastActionAt: lastEvent?.createdAt ?? null,
      },
      counts: dashboard.counts,
      today: dashboard.performance,
      lifetime: { ...lifetime, repliesSent, notesAdded },
      last30Days: { ...recent30, repliesSent: replies30 },
      daily: [...daily.values()],
      reminders: dashboard.reminders,
      recentActivity: recentEvents,
    };
  }

  /** Per-agent leaderboard for the admin's reports tab. */
  static async getAgentPerformance(range: { from?: Date; to?: Date } = {}) {
    const to = range.to ?? new Date();
    const from = range.from ?? new Date(to.getTime() - 30 * DAY_MS);

    const profiles = await prisma.supportAgentProfile.findMany({
      include: { user: { select: { id: true, name: true, email: true, phone: true } } },
    });

    return Promise.all(
      profiles.map(async (p) => {
        const scope: Prisma.SupportTicketWhereInput = {
          assignedToUserId: p.userId,
          createdAt: { gte: from, lte: to },
        };
        const [assigned, resolved, breached, rows, ratingAgg] = await Promise.all([
          prisma.supportTicket.count({ where: scope }),
          prisma.supportTicket.count({ where: { ...scope, status: { in: ['RESOLVED', 'CLOSED'] } } }),
          prisma.supportTicket.count({ where: { ...scope, slaBreached: true } }),
          prisma.supportTicket.findMany({
            where: { ...scope, resolvedAt: { not: null } },
            select: { createdAt: true, resolvedAt: true, firstResponseAt: true },
          }),
          prisma.supportTicket.aggregate({
            where: { ...scope, rating: { not: null } },
            _avg: { rating: true },
            _count: { rating: true },
          }),
        ]);

        const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

        return {
          userId: p.userId,
          name: p.user.name,
          seniority: p.seniority,
          isOnline: p.isOnline,
          assigned,
          resolved,
          breached,
          resolutionRate: assigned ? Math.round((resolved / assigned) * 100) : 0,
          avgResolutionMs: Math.round(
            avg(rows.filter((r) => r.resolvedAt).map((r) => r.resolvedAt!.getTime() - r.createdAt.getTime()))
          ),
          avgFirstResponseMs: Math.round(
            avg(
              rows
                .filter((r) => r.firstResponseAt)
                .map((r) => r.firstResponseAt!.getTime() - r.createdAt.getTime())
            )
          ),
          satisfactionAvg: ratingAgg._avg.rating ? Number(ratingAgg._avg.rating.toFixed(2)) : null,
          satisfactionCount: ratingAgg._count.rating,
        };
      })
    );
  }

  /**
   * Flat rows for the CSV export. Deliberately not paginated — the caller
   * bounds it with a date range instead, and streaming a report is a
   * different endpoint's problem.
   */
  static async getExportRows(filters: {
    from?: Date;
    to?: Date;
    status?: TicketStatus;
    priority?: TicketPriority;
    categoryId?: string;
  }) {
    const tickets = await prisma.supportTicket.findMany({
      where: {
        ...(filters.status && { status: filters.status }),
        ...(filters.priority && { priority: filters.priority }),
        ...(filters.categoryId && { categoryId: filters.categoryId }),
        ...((filters.from || filters.to) && {
          createdAt: {
            ...(filters.from && { gte: filters.from }),
            ...(filters.to && { lte: filters.to }),
          },
        }),
      },
      orderBy: { createdAt: 'desc' },
      take: 10000,
      include: {
        user: { select: { name: true, phone: true, email: true } },
        assignedTo: { select: { name: true } },
        categoryRef: { select: { name: true } },
        subCategory: { select: { name: true } },
      },
    });

    return tickets.map((t) => ({
      ticketNumber: t.ticketNumber,
      subject: t.subject,
      type: t.type,
      category: t.categoryRef?.name ?? t.category,
      subCategory: t.subCategory?.name ?? '',
      status: t.status,
      priority: t.priority,
      customerName: t.user.name,
      customerPhone: t.user.phone,
      customerEmail: t.user.email ?? '',
      assignedTo: t.assignedTo?.name ?? 'Unassigned',
      bookingId: t.bookingId ?? '',
      createdAt: t.createdAt.toISOString(),
      firstResponseAt: t.firstResponseAt?.toISOString() ?? '',
      resolvedAt: t.resolvedAt?.toISOString() ?? '',
      slaDueAt: t.slaDueAt?.toISOString() ?? '',
      slaBreached: t.slaBreached ? 'Yes' : 'No',
      escalationLevel: t.escalationLevel,
      reopenCount: t.reopenCount,
      rating: t.rating ?? '',
    }));
  }
}

export default TicketStatsService;
