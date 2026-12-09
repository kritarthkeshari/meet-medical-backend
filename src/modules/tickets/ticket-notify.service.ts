import prisma from '../../utils/prisma';
import { Role, TicketNotificationEvent } from '@prisma/client';
import logger from '../../utils/logger';
import { PushNotificationService } from '../../utils/push-notification';
import { getIO } from '../../config/socket';
import { TicketConfigService } from './ticket-config.service';
import { TicketAssignmentService } from './ticket-assignment.service';

/** Socket room a single ticket's live thread broadcasts into. */
export const ticketRoom = (ticketId: string) => `ticket_${ticketId}`;
/** Per-user room for desk-wide badges ("a ticket was assigned to you"). */
export const userTicketRoom = (userId: string) => `ticket_user_${userId}`;
/** Every admin and agent watching the queue. */
export const DESK_ROOM = 'ticket_desk';

export interface TicketNotifyContext {
  ticketId: string;
  ticketNumber: string;
  subject: string;
  /** The customer who owns the ticket. */
  ownerUserId: string;
  assignedToUserId?: string | null;
  /** Whoever performed the action — never notified about their own action. */
  actorUserId?: string | null;
}

/**
 * Ticket notifications, routed through the admin's notification matrix.
 *
 * Every send goes through `dispatch`, which reads the per-event audience
 * switches before touching a push token. Turning "Ticket Assigned → User" off
 * in the settings screen genuinely stops that push; it is not decoration.
 *
 * Socket delivery is separate and always on — it is how an open screen stays
 * live, not a notification the user can be spammed by.
 */
export class TicketNotifyService {
  /** Fire-and-forget socket emit; a dead socket layer must never fail a write. */
  static emit(room: string, event: string, payload: unknown): void {
    try {
      getIO().to(room).emit(event, payload);
    } catch (err) {
      logger.debug(`Ticket socket emit skipped (${event}): ${(err as Error).message}`);
    }
  }

  /**
   * Pushes the updated ticket into every screen currently showing it.
   *
   * The thread and the desk-wide queue get *different event names* on purpose.
   * An admin is in both rooms, so reusing one name would deliver the same
   * change twice — and with two different payload shapes, which is worse than
   * merely wasteful.
   */
  static emitTicketUpdate(ticketId: string, payload: unknown): void {
    this.emit(ticketRoom(ticketId), 'ticket:updated', payload);
    this.emit(DESK_ROOM, 'ticket:desk-updated', { ticketId, ticket: payload });
  }

  static emitNewMessage(ticketId: string, message: unknown): void {
    this.emit(ticketRoom(ticketId), 'ticket:message', message);
    this.emit(DESK_ROOM, 'ticket:desk-message', { ticketId, message });
  }

  /**
   * Resolves the audience for an event and pushes to each of them once.
   *
   * Deduped by user id, because a manager who is also the assignee should get
   * one notification, not three.
   */
  static async dispatch(
    event: TicketNotificationEvent,
    ctx: TicketNotifyContext,
    content: { title: string; body: string; data?: Record<string, string> }
  ): Promise<void> {
    try {
      const setting = await TicketConfigService.getNotificationSetting(event);
      const recipients = new Set<string>();

      if (setting.notifyUser) recipients.add(ctx.ownerUserId);
      if (setting.notifyAgent && ctx.assignedToUserId) recipients.add(ctx.assignedToUserId);

      if (setting.notifyTeamLead) {
        for (const id of await TicketAssignmentService.findEscalationTarget('TEAM_LEAD')) {
          recipients.add(id);
        }
      }
      if (setting.notifyAdmin) {
        const admins = await prisma.user.findMany({
          where: { role: Role.ADMIN, status: 'ACTIVE' },
          select: { id: true },
          take: 20,
        });
        for (const a of admins) recipients.add(a.id);
      }

      // Nobody wants a push telling them what they just did.
      if (ctx.actorUserId) recipients.delete(ctx.actorUserId);

      const data = {
        type: event,
        ticketId: ctx.ticketId,
        ticketNumber: ctx.ticketNumber,
        ...(content.data ?? {}),
      };

      // In-app badge, regardless of push channel — this is what makes the
      // agent dashboard counters move without a refresh.
      for (const userId of recipients) {
        this.emit(userTicketRoom(userId), 'ticket:notification', {
          event,
          ticketId: ctx.ticketId,
          ticketNumber: ctx.ticketNumber,
          title: content.title,
          body: content.body,
        });
      }

      if (!setting.channels.includes('PUSH')) return;

      await Promise.allSettled(
        [...recipients].map((userId) =>
          PushNotificationService.sendToUser(userId, content.title, content.body, data)
        )
      );
    } catch (err) {
      // A notification failure must never roll back the ticket write that
      // triggered it.
      logger.error(`Ticket notification (${event}) failed: ${(err as Error).message}`);
    }
  }

  /** Escalations go to a named set of people rather than the standard matrix. */
  static async notifyEscalationTargets(
    userIds: string[],
    ctx: TicketNotifyContext,
    content: { title: string; body: string }
  ): Promise<void> {
    try {
      for (const userId of userIds) {
        this.emit(userTicketRoom(userId), 'ticket:notification', {
          event: TicketNotificationEvent.TICKET_ESCALATED,
          ticketId: ctx.ticketId,
          ticketNumber: ctx.ticketNumber,
          title: content.title,
          body: content.body,
        });
      }
      await Promise.allSettled(
        userIds.map((userId) =>
          PushNotificationService.sendToUser(userId, content.title, content.body, {
            type: TicketNotificationEvent.TICKET_ESCALATED,
            ticketId: ctx.ticketId,
            ticketNumber: ctx.ticketNumber,
          })
        )
      );
    } catch (err) {
      logger.error(`Ticket escalation notification failed: ${(err as Error).message}`);
    }
  }
}

export default TicketNotifyService;
