import prisma from '../../utils/prisma';
import {
  Role,
  SupportSeniority,
  TicketPriority,
  TicketType,
  TicketAssignStrategy,
} from '@prisma/client';
import logger from '../../utils/logger';
import { TicketConfigService } from './ticket-config.service';

/** Seniority as a ladder, so `minSeniority` on a rule means "this or above". */
const SENIORITY_RANK: Record<SupportSeniority, number> = {
  JUNIOR: 0,
  AGENT: 1,
  SENIOR: 2,
  TEAM_LEAD: 3,
  MANAGER: 4,
};

const OPEN_STATUSES = ['OPEN', 'IN_PROGRESS', 'WAITING_FOR_USER'] as const;

/** "HH:mm" → minutes past midnight. Invalid input sorts to 0. */
function toMinutes(hhmm: string): number {
  const [h, m] = (hhmm || '00:00').split(':').map((n) => parseInt(n, 10));
  if (Number.isNaN(h)) return 0;
  return h * 60 + (Number.isNaN(m) ? 0 : m);
}

/**
 * Inclusive of both ends, and handles a window that wraps midnight (a night
 * shift running 22:00–06:00 would otherwise never match).
 */
function isWithinWindow(now: Date, start: string, end: string): boolean {
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const startMin = toMinutes(start);
  const endMin = toMinutes(end);
  if (startMin <= endMin) return nowMin >= startMin && nowMin <= endMin;
  return nowMin >= startMin || nowMin <= endMin;
}

export interface AgentCandidate {
  userId: string;
  name: string;
  seniority: SupportSeniority;
  openCount: number;
  maxOpenTickets: number;
  isOnline: boolean;
}

/**
 * Picks who a ticket lands on.
 *
 * The rules table is walked in `sortOrder` and the first rule whose conditions
 * match decides the strategy. If nothing matches — or the matching rule finds
 * no eligible agent — the ticket stays unassigned and shows up in the
 * "Unassigned Tickets" queue for someone to claim. That is deliberate: a
 * ticket parked in a visible queue is recoverable, one silently pinned on an
 * off-shift agent is not.
 */
export class TicketAssignmentService {
  /**
   * Every support agent with their current open load. Also the source for the
   * admin's "Assign / Reassign" picker, which is why it returns everyone
   * rather than only the eligible.
   */
  static async listAgents(options: { onlyAvailable?: boolean; categoryId?: string } = {}): Promise<AgentCandidate[]> {
    const profiles = await prisma.supportAgentProfile.findMany({
      where: options.onlyAvailable ? { acceptingNew: true } : undefined,
      include: { user: { select: { id: true, name: true, status: true } } },
    });

    const active = profiles.filter((p) => p.user && p.user.status === 'ACTIVE');
    if (active.length === 0) return [];

    // One grouped count beats N per-agent counts when the desk grows.
    const loads = await prisma.supportTicket.groupBy({
      by: ['assignedToUserId'],
      where: {
        assignedToUserId: { in: active.map((p) => p.userId) },
        status: { in: OPEN_STATUSES as unknown as any },
      },
      _count: { _all: true },
    });
    const loadByUser = new Map(loads.map((l) => [l.assignedToUserId!, l._count._all]));

    return active
      .filter((p) => {
        if (!options.categoryId) return true;
        // An empty list means "handles everything".
        return p.categoryIds.length === 0 || p.categoryIds.includes(options.categoryId);
      })
      .map((p) => ({
        userId: p.userId,
        name: p.user!.name,
        seniority: p.seniority,
        openCount: loadByUser.get(p.userId) ?? 0,
        maxOpenTickets: p.maxOpenTickets,
        isOnline: p.isOnline,
      }));
  }

  /**
   * Resolves the agent a new ticket should go to, or null to leave it in the
   * unassigned queue.
   */
  static async pickAssignee(ticket: {
    priority: TicketPriority;
    categoryId: string | null;
    type: TicketType;
  }): Promise<{ userId: string; ruleName: string } | null> {
    const settings = await TicketConfigService.getDeskSettings();
    if (!settings.autoAssignEnabled) return null;

    const rules = await prisma.ticketAutoAssignRule.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    if (rules.length === 0) return null;

    const now = new Date();

    for (const rule of rules) {
      if (rule.priority && rule.priority !== ticket.priority) continue;
      if (rule.categoryId && rule.categoryId !== ticket.categoryId) continue;
      if (rule.ticketType && rule.ticketType !== ticket.type) continue;
      if (!isWithinWindow(now, rule.workingHoursStart, rule.workingHoursEnd)) continue;

      if (rule.strategy === TicketAssignStrategy.UNASSIGNED) return null;

      if (rule.strategy === TicketAssignStrategy.SPECIFIC_AGENT) {
        if (!rule.targetUserId) continue;
        const target = await prisma.user.findFirst({
          where: { id: rule.targetUserId, status: 'ACTIVE' },
          select: { id: true },
        });
        if (!target) continue;
        return { userId: target.id, ruleName: rule.name };
      }

      let candidates = await this.listAgents({
        onlyAvailable: true,
        categoryId: ticket.categoryId ?? undefined,
      });

      candidates = candidates.filter((c) => c.openCount < c.maxOpenTickets);
      if (rule.minSeniority) {
        const floor = SENIORITY_RANK[rule.minSeniority];
        candidates = candidates.filter((c) => SENIORITY_RANK[c.seniority] >= floor);
      }
      // Prefer whoever is actually at their desk, but do not let an
      // all-offline desk stall the queue.
      const online = candidates.filter((c) => c.isOnline);
      if (online.length > 0) candidates = online;
      if (candidates.length === 0) continue;

      if (rule.strategy === TicketAssignStrategy.LEAST_LOADED) {
        candidates.sort((a, b) => a.openCount - b.openCount || a.userId.localeCompare(b.userId));
        return { userId: candidates[0].userId, ruleName: rule.name };
      }

      if (rule.strategy === TicketAssignStrategy.ROUND_ROBIN) {
        // "Next in rotation" without a cursor table: whoever was assigned
        // least recently goes next, which is the same order and survives
        // agents joining or leaving.
        const lastAssigned = await prisma.supportTicket.groupBy({
          by: ['assignedToUserId'],
          where: { assignedToUserId: { in: candidates.map((c) => c.userId) } },
          _max: { assignedAt: true },
        });
        const lastByUser = new Map(
          lastAssigned.map((l) => [l.assignedToUserId!, l._max.assignedAt?.getTime() ?? 0])
        );
        candidates.sort(
          (a, b) => (lastByUser.get(a.userId) ?? 0) - (lastByUser.get(b.userId) ?? 0)
        );
        return { userId: candidates[0].userId, ruleName: rule.name };
      }
    }

    return null;
  }

  /**
   * Who to escalate to. Support agents carry their seniority on their desk
   * profile; ADMIN falls back to the platform's admin users, since a desk
   * need not have a manager account for the buck to stop somewhere.
   */
  static async findEscalationTarget(
    target: 'TEAM_LEAD' | 'MANAGER' | 'ADMIN'
  ): Promise<string[]> {
    if (target === 'ADMIN') {
      const admins = await prisma.user.findMany({
        where: { role: Role.ADMIN, status: 'ACTIVE' },
        select: { id: true },
        take: 20,
      });
      return admins.map((a) => a.id);
    }

    const seniority: SupportSeniority =
      target === 'TEAM_LEAD' ? SupportSeniority.TEAM_LEAD : SupportSeniority.MANAGER;

    const profiles = await prisma.supportAgentProfile.findMany({
      where: { seniority, user: { status: 'ACTIVE' } },
      select: { userId: true },
      take: 20,
    });

    if (profiles.length > 0) return profiles.map((p) => p.userId);

    // No one holds that rank — do not swallow the escalation, send it up.
    logger.warn(`No ${target} configured for ticket escalation; falling back to admins`);
    return this.findEscalationTarget('ADMIN');
  }
}

export default TicketAssignmentService;
