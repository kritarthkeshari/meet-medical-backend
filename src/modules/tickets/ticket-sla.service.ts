import prisma from '../../utils/prisma';
import {
  TicketPriority,
  TicketStatus,
  TicketEventType,
  TicketNotificationEvent,
  TicketEscalationTrigger,
  TicketEscalationAction,
} from '@prisma/client';
import logger from '../../utils/logger';
import { TicketConfigService } from './ticket-config.service';
import { TicketAssignmentService } from './ticket-assignment.service';
import { TicketNotifyService } from './ticket-notify.service';

const HOUR_MS = 60 * 60 * 1000;

/**
 * The SLA clock and everything that runs off it.
 *
 * Two ideas hold this together:
 *
 *  - The deadline is *derived*, never entered. A sub-category's own SLA wins;
 *    absent that, the priority policy applies. Changing either recomputes the
 *    deadline from the ticket's creation time, so raising a ticket's priority
 *    tightens its existing deadline rather than granting it a fresh one.
 *  - The clock does not run while the desk is blocked on the customer.
 *    `WAITING_FOR_USER` pauses it; answering resumes it with the time already
 *    spent waiting credited back.
 */
export class TicketSlaService {
  /**
   * Resolution SLA in hours for a ticket, most specific source first.
   * Returns null when nothing is configured, which means "no deadline".
   */
  static async resolveSlaHours(params: {
    priority: TicketPriority;
    subCategoryId?: string | null;
  }): Promise<number | null> {
    if (params.subCategoryId) {
      const sub = await prisma.ticketSubCategory.findUnique({
        where: { id: params.subCategoryId },
        select: { slaHours: true },
      });
      if (sub?.slaHours) return sub.slaHours;
    }

    const policies = await TicketConfigService.listSlaPolicies();
    const match = policies.find((p) => p.priority === params.priority && p.isActive);
    return match?.resolutionHours ?? null;
  }

  /**
   * The deadline for a ticket, measured from when it was raised plus any time
   * already parked on the customer.
   */
  static async computeDueAt(params: {
    priority: TicketPriority;
    subCategoryId?: string | null;
    createdAt: Date;
    pausedMs?: number;
  }): Promise<Date | null> {
    const hours = await this.resolveSlaHours(params);
    if (!hours) return null;
    return new Date(params.createdAt.getTime() + hours * HOUR_MS + (params.pausedMs ?? 0));
  }

  /**
   * Recomputes and stores `slaDueAt` after a change that moves it — priority,
   * sub-category, or coming back from WAITING_FOR_USER.
   *
   * `extendByMs` credits back time the desk spent blocked; it is added to the
   * deadline rather than restarting the clock.
   */
  static async recompute(ticketId: string, extendByMs = 0): Promise<Date | null> {
    const ticket = await prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: {
        id: true,
        priority: true,
        subCategoryId: true,
        createdAt: true,
        slaDueAt: true,
        status: true,
      },
    });
    if (!ticket) return null;

    // A finished ticket keeps whatever deadline it finished against.
    if (ticket.status === TicketStatus.RESOLVED || ticket.status === TicketStatus.CLOSED) {
      return ticket.slaDueAt;
    }

    const base = await this.computeDueAt({
      priority: ticket.priority,
      subCategoryId: ticket.subCategoryId,
      createdAt: ticket.createdAt,
    });
    if (!base) {
      await prisma.supportTicket.update({ where: { id: ticketId }, data: { slaDueAt: null } });
      return null;
    }

    // Preserve credit already granted for earlier pauses.
    const alreadyCredited = ticket.slaDueAt
      ? Math.max(0, ticket.slaDueAt.getTime() - base.getTime())
      : 0;
    const due = new Date(base.getTime() + alreadyCredited + extendByMs);

    await prisma.supportTicket.update({
      where: { id: ticketId },
      data: { slaDueAt: due, ...(due > new Date() && { slaBreached: false }) },
    });
    return due;
  }

  /** Milliseconds left before breach; negative once breached, null if no SLA. */
  static remainingMs(slaDueAt: Date | null): number | null {
    if (!slaDueAt) return null;
    return slaDueAt.getTime() - Date.now();
  }

  /**
   * Marks newly-breached tickets and tells the desk.
   *
   * Runs on a timer, and is safe to run as often as you like: the
   * `slaBreached` flag makes each breach fire exactly once.
   */
  static async sweepBreaches(): Promise<number> {
    const now = new Date();
    const due = await prisma.supportTicket.findMany({
      where: {
        slaBreached: false,
        slaDueAt: { not: null, lt: now },
        status: { in: [TicketStatus.OPEN, TicketStatus.IN_PROGRESS] },
      },
      select: {
        id: true,
        ticketNumber: true,
        subject: true,
        userId: true,
        assignedToUserId: true,
        slaDueAt: true,
      },
      take: 200,
    });

    for (const ticket of due) {
      await prisma.supportTicket.update({
        where: { id: ticket.id },
        data: {
          slaBreached: true,
          events: {
            create: {
              type: TicketEventType.SLA_BREACHED,
              toValue: ticket.slaDueAt?.toISOString(),
              note: 'Resolution SLA passed without the ticket being resolved.',
            },
          },
        },
      });

      await TicketNotifyService.dispatch(
        TicketNotificationEvent.SLA_BREACH,
        {
          ticketId: ticket.id,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          ownerUserId: ticket.userId,
          assignedToUserId: ticket.assignedToUserId,
        },
        {
          title: `SLA breached — ${ticket.ticketNumber}`,
          body: `"${ticket.subject}" has passed its resolution deadline.`,
        }
      );
    }

    if (due.length > 0) logger.warn(`Ticket SLA: ${due.length} ticket(s) breached`);
    return due.length;
  }

  /**
   * Warns the assignee before the deadline, once, at the configured lead time.
   *
   * There is no "warned" column: the window is bounded on both sides, so a
   * ticket only qualifies during the sweep interval in which it crosses the
   * lead-time line.
   */
  static async sweepUpcomingBreaches(sweepIntervalMs: number): Promise<number> {
    const settings = await TicketConfigService.getDeskSettings();
    const leadMs = settings.slaAlertLeadHours * HOUR_MS;
    const now = Date.now();

    const upcoming = await prisma.supportTicket.findMany({
      where: {
        slaBreached: false,
        status: { in: [TicketStatus.OPEN, TicketStatus.IN_PROGRESS] },
        slaDueAt: {
          gt: new Date(now + leadMs - sweepIntervalMs),
          lte: new Date(now + leadMs),
        },
      },
      select: {
        id: true,
        ticketNumber: true,
        subject: true,
        userId: true,
        assignedToUserId: true,
      },
      take: 200,
    });

    for (const ticket of upcoming) {
      const targets: string[] = [];
      if (settings.alertAgent && ticket.assignedToUserId) targets.push(ticket.assignedToUserId);
      if (settings.alertTeamLead) {
        targets.push(...(await TicketAssignmentService.findEscalationTarget('TEAM_LEAD')));
      }
      if (settings.alertAdmin) {
        targets.push(...(await TicketAssignmentService.findEscalationTarget('ADMIN')));
      }
      if (targets.length === 0) continue;

      await TicketNotifyService.notifyEscalationTargets(
        [...new Set(targets)],
        {
          ticketId: ticket.id,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          ownerUserId: ticket.userId,
          assignedToUserId: ticket.assignedToUserId,
        },
        {
          title: `SLA due soon — ${ticket.ticketNumber}`,
          body: `"${ticket.subject}" breaches its SLA in under ${settings.slaAlertLeadHours}h.`,
        }
      );
    }

    return upcoming.length;
  }

  /**
   * Applies the escalation rules.
   *
   * `escalationLevel` doubles as the cursor: a ticket at level N is only
   * considered for rules ordered after N, so each rule fires at most once per
   * ticket and they fire in order rather than all at once when a ticket has
   * been ignored for a week.
   */
  static async sweepEscalations(): Promise<number> {
    const rules = await TicketConfigService.listEscalationRules();
    const active = rules.filter((r) => r.isActive);
    if (active.length === 0) return 0;

    const now = Date.now();
    let escalated = 0;

    for (const [index, rule] of active.entries()) {
      const thresholdDate = new Date(now - rule.thresholdHours * HOUR_MS);

      const where: any = {
        status: { in: [TicketStatus.OPEN, TicketStatus.IN_PROGRESS] },
        escalationLevel: { lte: index },
      };

      if (rule.trigger === TicketEscalationTrigger.NO_RESPONSE) {
        // Never answered, and old enough to qualify.
        where.firstResponseAt = null;
        where.createdAt = { lt: thresholdDate };
      } else if (rule.trigger === TicketEscalationTrigger.NO_RESOLUTION) {
        where.createdAt = { lt: thresholdDate };
      } else {
        where.slaBreached = true;
        where.slaDueAt = { not: null, lt: thresholdDate };
      }

      const candidates = await prisma.supportTicket.findMany({
        where,
        select: {
          id: true,
          ticketNumber: true,
          subject: true,
          userId: true,
          assignedToUserId: true,
          priority: true,
          escalationLevel: true,
        },
        take: 100,
      });

      for (const ticket of candidates) {
        const targets = await TicketAssignmentService.findEscalationTarget(rule.escalateTo);
        if (targets.length === 0) continue;

        const bumped = this.bumpPriority(ticket.priority);
        const reassignTo =
          rule.action === TicketEscalationAction.ESCALATE ? targets[0] : undefined;

        await prisma.supportTicket.update({
          where: { id: ticket.id },
          data: {
            escalationLevel: index + 1,
            escalatedAt: new Date(),
            ...(rule.action === TicketEscalationAction.ESCALATE && {
              priority: bumped,
              ...(reassignTo && {
                assignedToUserId: reassignTo,
                assignedAt: new Date(),
              }),
            }),
            events: {
              create: {
                type: TicketEventType.ESCALATED,
                fromValue: ticket.priority,
                toValue: rule.escalateTo,
                note: `${rule.name} — ${rule.action === 'ESCALATE' ? 'escalated to' : 'notified'} ${rule.escalateTo.replace('_', ' ').toLowerCase()}.`,
              },
            },
          },
        });

        if (rule.action === TicketEscalationAction.ESCALATE && bumped !== ticket.priority) {
          await this.recompute(ticket.id);
        }

        await TicketNotifyService.notifyEscalationTargets(
          targets,
          {
            ticketId: ticket.id,
            ticketNumber: ticket.ticketNumber,
            subject: ticket.subject,
            ownerUserId: ticket.userId,
            assignedToUserId: reassignTo ?? ticket.assignedToUserId,
          },
          {
            title: `Escalated — ${ticket.ticketNumber}`,
            body: `${rule.name}: "${ticket.subject}" needs attention.`,
          }
        );

        escalated += 1;
      }
    }

    if (escalated > 0) logger.warn(`Ticket escalation: ${escalated} ticket(s) escalated`);
    return escalated;
  }

  /**
   * Closes RESOLVED tickets the customer never came back to, so the queue
   * reflects live work rather than a growing pile of settled ones.
   */
  static async sweepAutoClose(): Promise<number> {
    const settings = await TicketConfigService.getDeskSettings();
    if (settings.autoCloseAfterDays <= 0) return 0;

    const cutoff = new Date(Date.now() - settings.autoCloseAfterDays * 24 * HOUR_MS);
    const stale = await prisma.supportTicket.findMany({
      where: { status: TicketStatus.RESOLVED, resolvedAt: { not: null, lt: cutoff } },
      select: { id: true, ticketNumber: true, subject: true, userId: true, assignedToUserId: true },
      take: 200,
    });

    for (const ticket of stale) {
      await prisma.supportTicket.update({
        where: { id: ticket.id },
        data: {
          status: TicketStatus.CLOSED,
          closedAt: new Date(),
          events: {
            create: {
              type: TicketEventType.CLOSED,
              fromValue: TicketStatus.RESOLVED,
              toValue: TicketStatus.CLOSED,
              note: `Auto-closed after ${settings.autoCloseAfterDays} days without a reply.`,
            },
          },
        },
      });

      TicketNotifyService.emitTicketUpdate(ticket.id, {
        id: ticket.id,
        status: TicketStatus.CLOSED,
      });
    }

    if (stale.length > 0) logger.info(`Ticket auto-close: ${stale.length} ticket(s) closed`);
    return stale.length;
  }

  private static bumpPriority(current: TicketPriority): TicketPriority {
    const ladder: TicketPriority[] = [
      TicketPriority.LOW,
      TicketPriority.MEDIUM,
      TicketPriority.HIGH,
      TicketPriority.URGENT,
    ];
    const idx = ladder.indexOf(current);
    return ladder[Math.min(idx + 1, ladder.length - 1)];
  }

  /**
   * The background worker. One timer drives every sweep; each is wrapped so a
   * failure in one never stops the others or kills the interval.
   */
  static startWorker(intervalMinutes = 5): NodeJS.Timeout {
    const intervalMs = intervalMinutes * 60 * 1000;

    const run = async () => {
      const sweeps: Array<[string, () => Promise<number>]> = [
        ['sla-breach', () => this.sweepBreaches()],
        ['sla-warning', () => this.sweepUpcomingBreaches(intervalMs)],
        ['escalation', () => this.sweepEscalations()],
        ['auto-close', () => this.sweepAutoClose()],
      ];
      for (const [name, sweep] of sweeps) {
        try {
          await sweep();
        } catch (err) {
          logger.error(`Ticket ${name} sweep failed: ${(err as Error).message}`);
        }
      }
    };

    logger.info(`Ticket SLA worker started (every ${intervalMinutes}m)`);
    const timer = setInterval(run, intervalMs);
    // Do not hold the process open on shutdown just for a sweep.
    timer.unref?.();
    // First pass shortly after boot rather than a full interval later.
    setTimeout(run, 30_000).unref?.();
    return timer;
  }
}

export default TicketSlaService;
