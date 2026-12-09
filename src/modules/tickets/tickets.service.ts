import { bookingIdFromTyped, bookingReferenceById } from '../../utils/booking-reference';
import prisma from '../../utils/prisma';
import { onTicketCreated } from '../admin-notifications/admin-notifications.hooks';
import {
  Prisma,
  Role,
  TicketCategory,
  TicketStatus,
  TicketPriority,
  TicketType,
  TicketSenderType,
  TicketMessageKind,
  TicketEventType,
  TicketNotificationEvent,
} from '@prisma/client';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../utils/errors';
import logger from '../../utils/logger';
import { TicketConfigService } from './ticket-config.service';
import { TicketAssignmentService } from './ticket-assignment.service';
import { TicketNotifyService, DESK_ROOM } from './ticket-notify.service';
import { TicketSlaService } from './ticket-sla.service';

/** Statuses where the desk still owes the customer work. */
const LIVE_STATUSES: TicketStatus[] = [
  TicketStatus.OPEN,
  TicketStatus.IN_PROGRESS,
  TicketStatus.WAITING_FOR_USER,
];

/** The person columns every ticket view needs; never the whole User row. */
const userSelect = {
  id: true,
  name: true,
  phone: true,
  email: true,
  role: true,
} satisfies Prisma.UserSelect;

const listInclude = {
  user: { select: userSelect },
  assignedTo: { select: userSelect },
  categoryRef: { select: { id: true, name: true, color: true, icon: true } },
  subCategory: { select: { id: true, name: true, slaHours: true } },
} satisfies Prisma.SupportTicketInclude;

export class TicketsService {
  // ── Reference numbers ──────────────────────────────────────────────────────

  /**
   * Next human-facing reference, e.g. "TKT-2026-000124".
   *
   * Counting this year's rows can collide under concurrent creates, so the
   * caller retries on the unique-constraint violation. A gapless sequence is
   * not worth a dedicated counter table here.
   */
  private static async nextTicketNumber(): Promise<string> {
    const year = new Date().getFullYear();
    const prefix = `TKT-${year}-`;
    const latest = await prisma.supportTicket.findFirst({
      where: { ticketNumber: { startsWith: prefix } },
      orderBy: { ticketNumber: 'desc' },
      select: { ticketNumber: true },
    });
    const lastSeq = latest ? parseInt(latest.ticketNumber.slice(prefix.length), 10) : 0;
    return `${prefix}${String((Number.isNaN(lastSeq) ? 0 : lastSeq) + 1).padStart(6, '0')}`;
  }

  // ── Creation ───────────────────────────────────────────────────────────────

  /**
   * Raises a ticket.
   *
   * Everything derived — priority, legacy category, SLA deadline, assignee —
   * is settled here so a ticket is never briefly in the queue without a clock
   * or an owner. The opening description is written into the thread as the
   * first message too, so the conversation view has a real first turn rather
   * than a header the reply box hangs off.
   */
  static async createTicket(
    userId: string,
    data: {
      subject: string;
      description: string;
      /** Legacy enum, still accepted from older app builds. */
      category?: TicketCategory;
      categoryId?: string;
      subCategoryId?: string;
      type?: TicketType;
      priority?: TicketPriority;
      bookingId?: string;
      bookingType?: string;
      serviceType?: string;
      locationText?: string;
      attachmentUrls?: string[];
    },
    options: {
      /** Set when an admin/agent files this on the customer's behalf. */
      createdByUserId?: string;
      /** Admin may pin an assignee at creation, skipping auto-assignment. */
      assignToUserId?: string;
      /** Staff-only note captured on the create form. */
      internalNote?: string;
    } = {}
  ) {
    const owner = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!owner) throw new NotFoundError('User not found');

    // Resolve the configurable category, and inherit its defaults.
    let categoryRef = null;
    if (data.categoryId) {
      categoryRef = await prisma.ticketCategoryConfig.findUnique({
        where: { id: data.categoryId },
      });
      if (!categoryRef) throw new BadRequestError('That ticket category no longer exists.');
      if (!categoryRef.isActive) throw new BadRequestError('That ticket category is not accepting new tickets.');
    }

    if (data.subCategoryId) {
      const sub = await prisma.ticketSubCategory.findUnique({ where: { id: data.subCategoryId } });
      if (!sub) throw new BadRequestError('That sub-category no longer exists.');
      if (categoryRef && sub.categoryId !== categoryRef.id) {
        throw new BadRequestError('That sub-category does not belong to the chosen category.');
      }
      if (!categoryRef) {
        categoryRef = await prisma.ticketCategoryConfig.findUnique({ where: { id: sub.categoryId } });
      }
    }

    const priority = data.priority ?? categoryRef?.defaultPriority ?? TicketPriority.MEDIUM;
    const legacyCategory =
      data.category ?? categoryRef?.legacyCategory ?? TicketCategory.OTHER;
    const type = data.type ?? TicketType.COMPLAINT;

    const now = new Date();
    const slaDueAt = await TicketSlaService.computeDueAt({
      priority,
      subCategoryId: data.subCategoryId,
      createdAt: now,
    });

    // Explicit assignment wins; otherwise let the rules decide.
    let assignment: { userId: string; ruleName: string } | null = null;
    if (options.assignToUserId) {
      const agent = await prisma.user.findFirst({
        where: { id: options.assignToUserId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (!agent) throw new BadRequestError('That agent account is not available.');
      assignment = { userId: agent.id, ruleName: 'Manual assignment' };
    } else {
      assignment = await TicketAssignmentService.pickAssignee({
        priority,
        categoryId: categoryRef?.id ?? null,
        type,
      });
    }

    const preview = data.description.slice(0, 140);

    // Retry once on a reference-number race.
    let ticket;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        ticket = await prisma.supportTicket.create({
          data: {
            ticketNumber: await this.nextTicketNumber(),
            userId,
            subject: data.subject,
            description: data.description,
            category: legacyCategory,
            categoryId: categoryRef?.id ?? null,
            subCategoryId: data.subCategoryId ?? null,
            type,
            priority,
            bookingId: data.bookingId ? await bookingIdFromTyped(data.bookingId) : null,
            bookingType: data.bookingType ?? null,
            serviceType: data.serviceType ?? null,
            locationText: data.locationText ?? null,
            attachmentUrls: data.attachmentUrls ?? [],
            createdByUserId: options.createdByUserId ?? null,
            slaDueAt,
            lastMessageAt: now,
            lastMessagePreview: preview,
            unreadForAgent: 1,
            ...(assignment && {
              assignedToUserId: assignment.userId,
              assignedAt: now,
              assignedByUserId: options.createdByUserId ?? null,
            }),
            messages: {
              create: {
                senderUserId: userId,
                senderType: TicketSenderType.USER,
                kind: TicketMessageKind.REPLY,
                body: data.description,
                attachmentUrls: data.attachmentUrls ?? [],
                label: 'Initial Request',
              },
            },
            events: {
              create: [
                {
                  type: TicketEventType.CREATED,
                  actorUserId: options.createdByUserId ?? userId,
                  toValue: TicketStatus.OPEN,
                },
                ...(assignment
                  ? [
                      {
                        type: TicketEventType.ASSIGNED,
                        actorUserId: options.createdByUserId ?? null,
                        toValue: assignment.userId,
                        note: assignment.ruleName,
                      },
                    ]
                  : []),
              ],
            },
            ...(data.attachmentUrls?.length && {
              attachments: {
                create: data.attachmentUrls.map((key, i) => ({
                  fileKey: key,
                  fileName: key.split('/').pop() || `attachment_${i + 1}`,
                  uploadedById: userId,
                })),
              },
            }),
          },
          include: listInclude,
        });
        break;
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002' &&
          attempt < 2
        ) {
          logger.warn('Ticket number collision, retrying');
          continue;
        }
        throw err;
      }
    }
    if (!ticket) throw new BadRequestError('Could not raise your ticket. Please try again.');

    if (options.internalNote) {
      await this.addMessage(ticket.id, options.createdByUserId ?? userId, {
        body: options.internalNote,
        kind: TicketMessageKind.INTERNAL_NOTE,
        senderType: TicketSenderType.AGENT,
      });
    }

    TicketNotifyService.emitTicketUpdate(ticket.id, ticket);

    await TicketNotifyService.dispatch(
      TicketNotificationEvent.TICKET_CREATED,
      {
        ticketId: ticket.id,
        ticketNumber: ticket.ticketNumber,
        subject: ticket.subject,
        ownerUserId: ticket.userId,
        assignedToUserId: ticket.assignedToUserId,
        actorUserId: options.createdByUserId ?? userId,
      },
      {
        title: `Ticket raised — ${ticket.ticketNumber}`,
        body: `"${ticket.subject}" has been logged. We will get back to you shortly.`,
      }
    );

    if (assignment) {
      await TicketNotifyService.dispatch(
        TicketNotificationEvent.TICKET_ASSIGNED,
        {
          ticketId: ticket.id,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          ownerUserId: ticket.userId,
          assignedToUserId: assignment.userId,
          actorUserId: options.createdByUserId ?? undefined,
        },
        {
          title: `Assigned to you — ${ticket.ticketNumber}`,
          body: `"${ticket.subject}" (${priority.toLowerCase()} priority).`,
        }
      );
    }

    onTicketCreated({
      id: ticket.id,
      ticketNumber: ticket.ticketNumber,
      subject: ticket.subject,
      userId: ticket.userId,
    });

    return ticket;
  }

  // ── Customer-facing reads ──────────────────────────────────────────────────

  static async getMyTickets(
    userId: string,
    filters: { status?: TicketStatus; page?: number; limit?: number; search?: string }
  ) {
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.min(100, filters.limit ?? 20);

    const where: Prisma.SupportTicketWhereInput = {
      userId,
      ...(filters.status && { status: filters.status }),
      ...(filters.search && {
        OR: [
          { subject: { contains: filters.search, mode: 'insensitive' } },
          { ticketNumber: { contains: filters.search, mode: 'insensitive' } },
        ],
      }),
    };

    const [tickets, total] = await Promise.all([
      prisma.supportTicket.findMany({
        where,
        include: listInclude,
        orderBy: { updatedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.supportTicket.count({ where }),
    ]);

    return {
      tickets,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * One ticket for its owner, with the conversation.
   *
   * Internal notes are filtered out at the query, not in the serializer — a
   * staff-only note must not be one forgotten `delete` away from reaching a
   * customer.
   */
  static async getMyTicketById(userId: string, ticketId: string) {
    const ticket = await prisma.supportTicket.findFirst({
      where: { id: ticketId, userId },
      include: {
        ...listInclude,
        messages: {
          where: { kind: { not: TicketMessageKind.INTERNAL_NOTE }, isDeleted: false },
          orderBy: { createdAt: 'asc' },
          include: { sender: { select: { id: true, name: true, role: true } } },
        },
        events: {
          where: {
            type: {
              in: [
                TicketEventType.CREATED,
                TicketEventType.STATUS_CHANGED,
                TicketEventType.RESOLVED,
                TicketEventType.CLOSED,
                TicketEventType.REOPENED,
              ],
            },
          },
          orderBy: { createdAt: 'asc' },
        },
        attachments: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!ticket) throw new NotFoundError('Ticket not found');
    return {
      ...ticket,
      bookingReference: ticket.bookingId ? await bookingReferenceById(ticket.bookingId) : null,
    };
  }

  /** Clears the customer's unread badge and stamps the agent messages read. */
  static async markReadByUser(userId: string, ticketId: string) {
    const ticket = await prisma.supportTicket.findFirst({
      where: { id: ticketId, userId },
      select: { id: true },
    });
    if (!ticket) throw new NotFoundError('Ticket not found');

    await prisma.$transaction([
      prisma.ticketMessage.updateMany({
        where: { ticketId, senderType: { not: TicketSenderType.USER }, readAt: null },
        data: { readAt: new Date() },
      }),
      prisma.supportTicket.update({ where: { id: ticketId }, data: { unreadForUser: 0 } }),
    ]);

    return { ticketId, unreadForUser: 0 };
  }

  // ── Conversation ───────────────────────────────────────────────────────────

  /**
   * The single write path for every message on a ticket — customer reply,
   * agent reply and internal note all land here, so the denormalised
   * conversation columns and the unread counters can never drift from the
   * thread.
   */
  private static async addMessage(
    ticketId: string,
    senderUserId: string | null,
    params: {
      body: string;
      kind?: TicketMessageKind;
      senderType: TicketSenderType;
      attachmentUrls?: string[];
      label?: string;
    }
  ) {
    const kind = params.kind ?? TicketMessageKind.REPLY;
    const isInternal = kind === TicketMessageKind.INTERNAL_NOTE;
    const fromUser = params.senderType === TicketSenderType.USER;

    const message = await prisma.ticketMessage.create({
      data: {
        ticketId,
        senderUserId,
        senderType: params.senderType,
        kind,
        body: params.body,
        attachmentUrls: params.attachmentUrls ?? [],
        label: params.label,
      },
      include: { sender: { select: { id: true, name: true, role: true } } },
    });

    // An internal note is not part of the conversation the customer sees, so
    // it must not move the "last message" or light up their unread badge.
    if (!isInternal) {
      await prisma.supportTicket.update({
        where: { id: ticketId },
        data: {
          lastMessageAt: message.createdAt,
          lastMessagePreview: params.body.slice(0, 140),
          ...(fromUser
            ? { unreadForAgent: { increment: 1 } }
            : { unreadForUser: { increment: 1 } }),
        },
      });
    }

    if (params.attachmentUrls?.length) {
      await prisma.ticketAttachment.createMany({
        data: params.attachmentUrls.map((key, i) => ({
          ticketId,
          fileKey: key,
          fileName: key.split('/').pop() || `attachment_${i + 1}`,
          uploadedById: senderUserId,
        })),
      });
    }

    return message;
  }

  /**
   * The customer replies.
   *
   * A reply on a ticket parked in WAITING_FOR_USER unblocks the desk: the
   * status returns to IN_PROGRESS and the SLA clock is credited for the time
   * spent waiting, so the desk is not punished for the customer's delay.
   */
  static async postUserMessage(
    userId: string,
    ticketId: string,
    data: { body: string; attachmentUrls?: string[] }
  ) {
    const ticket = await prisma.supportTicket.findFirst({
      where: { id: ticketId, userId },
      include: { events: { where: { type: TicketEventType.STATUS_CHANGED }, orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    if (!ticket) throw new NotFoundError('Ticket not found');
    if (ticket.status === TicketStatus.CLOSED) {
      throw new BadRequestError('This ticket is closed. Reopen it to continue the conversation.');
    }

    const message = await this.addMessage(ticketId, userId, {
      body: data.body,
      senderType: TicketSenderType.USER,
      attachmentUrls: data.attachmentUrls,
    });

    if (ticket.status === TicketStatus.WAITING_FOR_USER) {
      const waitingSince = ticket.events[0]?.createdAt ?? ticket.updatedAt;
      const pausedMs = Math.max(0, Date.now() - waitingSince.getTime());

      await prisma.supportTicket.update({
        where: { id: ticketId },
        data: {
          status: TicketStatus.IN_PROGRESS,
          events: {
            create: {
              type: TicketEventType.STATUS_CHANGED,
              actorUserId: userId,
              fromValue: TicketStatus.WAITING_FOR_USER,
              toValue: TicketStatus.IN_PROGRESS,
              note: 'Customer replied.',
            },
          },
        },
      });
      await TicketSlaService.recompute(ticketId, pausedMs);
    }

    TicketNotifyService.emitNewMessage(ticketId, message);

    await TicketNotifyService.dispatch(
      TicketNotificationEvent.NEW_REPLY,
      {
        ticketId,
        ticketNumber: ticket.ticketNumber,
        subject: ticket.subject,
        ownerUserId: ticket.userId,
        assignedToUserId: ticket.assignedToUserId,
        actorUserId: userId,
      },
      {
        title: `New reply — ${ticket.ticketNumber}`,
        body: data.body.slice(0, 120),
      }
    );

    return message;
  }

  /**
   * An agent replies, or leaves an internal note.
   *
   * The first customer-visible reply stamps `firstResponseAt` (the metric the
   * agent dashboard reports) and moves an untouched ticket to IN_PROGRESS, so
   * nobody has to remember to set the status by hand after answering.
   */
  static async postAgentMessage(
    actorUserId: string,
    ticketId: string,
    data: {
      body: string;
      internal?: boolean;
      attachmentUrls?: string[];
      label?: string;
      /** Move the ticket in the same action, e.g. reply-and-resolve. */
      status?: TicketStatus;
    }
  ) {
    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundError('Ticket not found');

    const isInternal = data.internal === true;

    // Answering an unassigned ticket takes ownership of it. Without this the
    // customer keeps seeing "waiting for an agent" while an agent is actively
    // replying to them, and the ticket never leaves the unassigned queue.
    if (!isInternal && !ticket.assignedToUserId) {
      await this.assignTicket(actorUserId, ticketId, actorUserId, 'Answered by this agent.');
    }

    const message = await this.addMessage(ticketId, actorUserId, {
      body: data.body,
      kind: isInternal ? TicketMessageKind.INTERNAL_NOTE : TicketMessageKind.REPLY,
      senderType: TicketSenderType.AGENT,
      attachmentUrls: data.attachmentUrls,
      label: data.label,
    });

    await prisma.ticketEvent.create({
      data: {
        ticketId,
        actorUserId,
        type: isInternal ? TicketEventType.NOTE_ADDED : TicketEventType.REPLIED,
      },
    });

    if (!isInternal) {
      const patch: Prisma.SupportTicketUpdateInput = {};
      if (!ticket.firstResponseAt) patch.firstResponseAt = message.createdAt;
      // Keep the legacy single-reply field alive for older app builds.
      if (!ticket.adminResponse) {
        patch.adminResponse = data.body;
        patch.respondedAt = message.createdAt;
      }
      if (Object.keys(patch).length > 0) {
        await prisma.supportTicket.update({ where: { id: ticketId }, data: patch });
      }

      if (!data.status && ticket.status === TicketStatus.OPEN) {
        await this.changeStatus(actorUserId, ticketId, TicketStatus.IN_PROGRESS, {
          silent: true,
          note: 'Agent replied.',
        });
      }
    }

    if (data.status && data.status !== ticket.status) {
      await this.changeStatus(actorUserId, ticketId, data.status);
    }

    // Internal notes stay on the desk channel; they never reach the customer's
    // ticket room.
    if (isInternal) {
      TicketNotifyService.emit(DESK_ROOM, 'ticket:note', { ticketId, message });
    } else {
      TicketNotifyService.emitNewMessage(ticketId, message);
      await TicketNotifyService.dispatch(
        TicketNotificationEvent.NEW_REPLY,
        {
          ticketId,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          ownerUserId: ticket.userId,
          assignedToUserId: ticket.assignedToUserId,
          actorUserId,
        },
        {
          title: `Update on ${ticket.ticketNumber}`,
          body: data.body.slice(0, 120),
        }
      );
    }

    return message;
  }

  /**
   * Moves a ticket off WAITING_FOR_USER because the customer has opened the
   * thread.
   *
   * "Waiting for user" is a statement about who the desk is blocked on. Once
   * the customer is present it is no longer true, and leaving it up meant an
   * agent watching someone type at them under a banner saying they were
   * waiting on that person. Silent, because the customer did not ask for a
   * status change and does not need a push about one.
   */
  static async clearWaitingOnCustomerPresence(ticketId: string, customerUserId: string) {
    const ticket = await prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: { id: true, status: true, userId: true },
    });
    if (!ticket) return null;
    if (ticket.userId !== customerUserId) return null;
    if (ticket.status !== TicketStatus.WAITING_FOR_USER) return null;

    return this.changeStatus(customerUserId, ticketId, TicketStatus.IN_PROGRESS, {
      silent: true,
      note: 'Customer opened the conversation.',
    });
  }

  /** Clears the desk-side unread badge. */
  static async markReadByAgent(ticketId: string) {
    await prisma.$transaction([
      prisma.ticketMessage.updateMany({
        where: { ticketId, senderType: TicketSenderType.USER, readAt: null },
        data: { readAt: new Date() },
      }),
      prisma.supportTicket.update({ where: { id: ticketId }, data: { unreadForAgent: 0 } }),
    ]);
    return { ticketId, unreadForAgent: 0 };
  }

  // ── Status, assignment, priority ───────────────────────────────────────────

  /**
   * Moves a ticket, recording the transition and keeping the lifecycle
   * timestamps consistent with it.
   *
   * `silent` suppresses the customer notification for transitions they did not
   * ask about — the automatic OPEN → IN_PROGRESS on an agent's first reply
   * would otherwise arrive as a second, redundant push right behind the reply.
   */
  static async changeStatus(
    actorUserId: string | null,
    ticketId: string,
    status: TicketStatus,
    options: { note?: string; silent?: boolean } = {}
  ) {
    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundError('Ticket not found');
    if (ticket.status === status) return ticket;

    const now = new Date();
    const eventType =
      status === TicketStatus.RESOLVED
        ? TicketEventType.RESOLVED
        : status === TicketStatus.CLOSED
          ? TicketEventType.CLOSED
          : TicketEventType.STATUS_CHANGED;

    const updated = await prisma.supportTicket.update({
      where: { id: ticketId },
      data: {
        status,
        ...(status === TicketStatus.RESOLVED && {
          resolvedAt: now,
          resolvedByUserId: actorUserId,
        }),
        ...(status === TicketStatus.CLOSED && { closedAt: now }),
        // Coming back from a terminal state means the work is live again.
        ...((status === TicketStatus.OPEN || status === TicketStatus.IN_PROGRESS) && {
          resolvedAt: null,
          closedAt: null,
        }),
        events: {
          create: {
            type: eventType,
            actorUserId,
            fromValue: ticket.status,
            toValue: status,
            note: options.note,
          },
        },
        messages: {
          create: {
            senderUserId: actorUserId,
            senderType: TicketSenderType.SYSTEM,
            kind: TicketMessageKind.SYSTEM_EVENT,
            body: `Ticket status changed from ${ticket.status.replace(/_/g, ' ')} to ${status.replace(/_/g, ' ')}.`,
            label: 'Status Changed',
          },
        },
      },
      include: listInclude,
    });

    // The clock resumes from wherever it was paused, rather than restarting.
    if (ticket.status === TicketStatus.WAITING_FOR_USER && status === TicketStatus.IN_PROGRESS) {
      const pausedMs = Math.max(0, now.getTime() - ticket.updatedAt.getTime());
      await TicketSlaService.recompute(ticketId, pausedMs);
    }

    TicketNotifyService.emitTicketUpdate(ticketId, updated);

    if (!options.silent) {
      const event =
        status === TicketStatus.RESOLVED
          ? TicketNotificationEvent.TICKET_RESOLVED
          : status === TicketStatus.CLOSED
            ? TicketNotificationEvent.TICKET_CLOSED
            : TicketNotificationEvent.STATUS_CHANGED;

      await TicketNotifyService.dispatch(
        event,
        {
          ticketId,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          ownerUserId: ticket.userId,
          assignedToUserId: ticket.assignedToUserId,
          actorUserId,
        },
        {
          title: `${ticket.ticketNumber} is now ${status.replace(/_/g, ' ').toLowerCase()}`,
          body: `"${ticket.subject}"${options.note ? ` — ${options.note}` : ''}`,
        }
      );
    }

    return updated;
  }

  /** Assigns or reassigns; pass null to drop it back into the queue. */
  static async assignTicket(
    actorUserId: string,
    ticketId: string,
    assigneeUserId: string | null,
    note?: string
  ) {
    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundError('Ticket not found');

    if (assigneeUserId) {
      const agent = await prisma.user.findFirst({
        where: { id: assigneeUserId, status: 'ACTIVE' },
        select: { id: true, name: true, role: true },
      });
      if (!agent) throw new BadRequestError('That agent account is not available.');
      if (agent.role !== Role.SUPPORT_AGENT && agent.role !== Role.ADMIN) {
        throw new BadRequestError('Tickets can only be assigned to a support agent or an admin.');
      }
    }

    const wasAssigned = Boolean(ticket.assignedToUserId);
    const updated = await prisma.supportTicket.update({
      where: { id: ticketId },
      data: {
        assignedToUserId: assigneeUserId,
        assignedAt: assigneeUserId ? new Date() : null,
        assignedByUserId: actorUserId,
        events: {
          create: {
            type: assigneeUserId
              ? wasAssigned
                ? TicketEventType.REASSIGNED
                : TicketEventType.ASSIGNED
              : TicketEventType.UNASSIGNED,
            actorUserId,
            fromValue: ticket.assignedToUserId,
            toValue: assigneeUserId,
            note,
          },
        },
      },
      include: listInclude,
    });

    TicketNotifyService.emitTicketUpdate(ticketId, updated);

    if (assigneeUserId) {
      await TicketNotifyService.dispatch(
        TicketNotificationEvent.TICKET_ASSIGNED,
        {
          ticketId,
          ticketNumber: ticket.ticketNumber,
          subject: ticket.subject,
          ownerUserId: ticket.userId,
          assignedToUserId: assigneeUserId,
          actorUserId,
        },
        {
          title: `Assigned to you — ${ticket.ticketNumber}`,
          body: `"${ticket.subject}" (${ticket.priority.toLowerCase()} priority).`,
        }
      );
    }

    return updated;
  }

  /** Changing priority or sub-category moves the deadline with it. */
  static async updateTicketFields(
    actorUserId: string,
    ticketId: string,
    data: {
      priority?: TicketPriority;
      categoryId?: string | null;
      subCategoryId?: string | null;
      type?: TicketType;
      subject?: string;
      locationText?: string;
      bookingId?: string | null;
      bookingType?: string | null;
    }
  ) {
    if (data.bookingId) data = { ...data, bookingId: await bookingIdFromTyped(data.bookingId) };
    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundError('Ticket not found');

    const events: Prisma.TicketEventCreateWithoutTicketInput[] = [];
    if (data.priority && data.priority !== ticket.priority) {
      events.push({
        type: TicketEventType.PRIORITY_CHANGED,
        actor: { connect: { id: actorUserId } },
        fromValue: ticket.priority,
        toValue: data.priority,
      });
    }
    if (data.categoryId !== undefined && data.categoryId !== ticket.categoryId) {
      events.push({
        type: TicketEventType.CATEGORY_CHANGED,
        actor: { connect: { id: actorUserId } },
        fromValue: ticket.categoryId,
        toValue: data.categoryId,
      });
    }

    // Keep the legacy enum aligned so old app builds keep labelling correctly.
    let legacyCategory: TicketCategory | undefined;
    if (data.categoryId) {
      const cat = await prisma.ticketCategoryConfig.findUnique({ where: { id: data.categoryId } });
      if (!cat) throw new BadRequestError('That ticket category no longer exists.');
      legacyCategory = cat.legacyCategory;
    }

    const updated = await prisma.supportTicket.update({
      where: { id: ticketId },
      data: {
        ...data,
        ...(legacyCategory && { category: legacyCategory }),
        ...(events.length > 0 && { events: { create: events } }),
      },
      include: listInclude,
    });

    if (data.priority !== undefined || data.subCategoryId !== undefined) {
      await TicketSlaService.recompute(ticketId);
    }

    TicketNotifyService.emitTicketUpdate(ticketId, updated);
    return updated;
  }

  /** Manual escalation from the ticket detail screen. */
  static async escalateTicket(
    actorUserId: string,
    ticketId: string,
    target: 'TEAM_LEAD' | 'MANAGER' | 'ADMIN',
    note?: string
  ) {
    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundError('Ticket not found');

    const targets = await TicketAssignmentService.findEscalationTarget(target);
    if (targets.length === 0) {
      throw new BadRequestError('No one is configured at that level to escalate to.');
    }

    const updated = await prisma.supportTicket.update({
      where: { id: ticketId },
      data: {
        escalationLevel: { increment: 1 },
        escalatedAt: new Date(),
        events: {
          create: {
            type: TicketEventType.ESCALATED,
            actorUserId,
            toValue: target,
            note,
          },
        },
      },
      include: listInclude,
    });

    await TicketNotifyService.notifyEscalationTargets(
      targets,
      {
        ticketId,
        ticketNumber: ticket.ticketNumber,
        subject: ticket.subject,
        ownerUserId: ticket.userId,
        assignedToUserId: ticket.assignedToUserId,
        actorUserId,
      },
      {
        title: `Escalated — ${ticket.ticketNumber}`,
        body: note || `"${ticket.subject}" has been escalated for attention.`,
      }
    );

    TicketNotifyService.emitTicketUpdate(ticketId, updated);
    return updated;
  }

  // ── Customer lifecycle actions ─────────────────────────────────────────────

  /**
   * The customer reopens a resolved ticket instead of filing a duplicate.
   *
   * Bounded by the desk's reopen window: past it, a fresh ticket is the right
   * answer, and the error says so.
   */
  static async reopenTicket(userId: string, ticketId: string, reason: string) {
    const ticket = await prisma.supportTicket.findFirst({ where: { id: ticketId, userId } });
    if (!ticket) throw new NotFoundError('Ticket not found');
    if (LIVE_STATUSES.includes(ticket.status)) {
      throw new BadRequestError('This ticket is already open.');
    }

    const settings = await TicketConfigService.getDeskSettings();
    const since = ticket.resolvedAt ?? ticket.closedAt ?? ticket.updatedAt;
    const days = (Date.now() - since.getTime()) / (24 * 60 * 60 * 1000);
    if (settings.reopenWindowDays > 0 && days > settings.reopenWindowDays) {
      throw new BadRequestError(
        `This ticket was closed more than ${settings.reopenWindowDays} days ago. Please raise a new ticket.`
      );
    }

    const updated = await prisma.supportTicket.update({
      where: { id: ticketId },
      data: {
        status: TicketStatus.OPEN,
        resolvedAt: null,
        closedAt: null,
        slaBreached: false,
        reopenCount: { increment: 1 },
        unreadForAgent: { increment: 1 },
        events: {
          create: {
            type: TicketEventType.REOPENED,
            actorUserId: userId,
            fromValue: ticket.status,
            toValue: TicketStatus.OPEN,
            note: reason,
          },
        },
        messages: {
          create: {
            senderUserId: userId,
            senderType: TicketSenderType.USER,
            kind: TicketMessageKind.REPLY,
            body: reason,
            label: 'Reopened',
          },
        },
      },
      include: listInclude,
    });

    // A reopened ticket gets a fresh clock — the original deadline is spent.
    const dueAt = await TicketSlaService.computeDueAt({
      priority: updated.priority,
      subCategoryId: updated.subCategoryId,
      createdAt: new Date(),
    });
    await prisma.supportTicket.update({ where: { id: ticketId }, data: { slaDueAt: dueAt } });

    TicketNotifyService.emitTicketUpdate(ticketId, updated);
    await TicketNotifyService.dispatch(
      TicketNotificationEvent.STATUS_CHANGED,
      {
        ticketId,
        ticketNumber: ticket.ticketNumber,
        subject: ticket.subject,
        ownerUserId: ticket.userId,
        assignedToUserId: ticket.assignedToUserId,
        actorUserId: userId,
      },
      {
        title: `Reopened — ${ticket.ticketNumber}`,
        body: reason.slice(0, 120),
      }
    );

    return updated;
  }

  static async rateTicket(
    userId: string,
    ticketId: string,
    data: { rating: number; comment?: string }
  ) {
    const ticket = await prisma.supportTicket.findFirst({ where: { id: ticketId, userId } });
    if (!ticket) throw new NotFoundError('Ticket not found');
    if (ticket.status !== TicketStatus.RESOLVED && ticket.status !== TicketStatus.CLOSED) {
      throw new BadRequestError('You can rate the support once the ticket is resolved.');
    }
    if (data.rating < 1 || data.rating > 5) {
      throw new BadRequestError('Rating must be between 1 and 5.');
    }

    return prisma.supportTicket.update({
      where: { id: ticketId },
      data: {
        rating: data.rating,
        ratingComment: data.comment,
        events: {
          create: {
            type: TicketEventType.RATED,
            actorUserId: userId,
            toValue: String(data.rating),
            note: data.comment,
          },
        },
      },
      include: listInclude,
    });
  }

  /** The customer closes their own ticket. */
  static async closeByUser(userId: string, ticketId: string) {
    const ticket = await prisma.supportTicket.findFirst({
      where: { id: ticketId, userId },
      select: { id: true },
    });
    if (!ticket) throw new NotFoundError('Ticket not found');
    return this.changeStatus(userId, ticketId, TicketStatus.CLOSED, {
      note: 'Closed by the customer.',
    });
  }

  // ── Desk-facing reads ──────────────────────────────────────────────────────

  /**
   * The admin/agent queue.
   *
   * `assignedToUserId: null` is meaningful here (the unassigned queue), so the
   * caller distinguishes "not filtering" from "filtering for nobody" with the
   * explicit `unassignedOnly` flag rather than an ambiguous null.
   */
  static async listAllTickets(filters: {
    status?: TicketStatus;
    statuses?: TicketStatus[];
    category?: TicketCategory;
    categoryId?: string;
    subCategoryId?: string;
    priority?: TicketPriority;
    type?: TicketType;
    assignedToUserId?: string;
    unassignedOnly?: boolean;
    slaBreachedOnly?: boolean;
    userId?: string;
    search?: string;
    from?: Date;
    to?: Date;
    page?: number;
    limit?: number;
    sortBy?: 'createdAt' | 'updatedAt' | 'priority' | 'slaDueAt';
    sortDir?: 'asc' | 'desc';
  }) {
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.min(200, filters.limit ?? 20);

    const where: Prisma.SupportTicketWhereInput = {
      ...(filters.status && { status: filters.status }),
      ...(filters.statuses?.length && { status: { in: filters.statuses } }),
      ...(filters.category && { category: filters.category }),
      ...(filters.categoryId && { categoryId: filters.categoryId }),
      ...(filters.subCategoryId && { subCategoryId: filters.subCategoryId }),
      ...(filters.priority && { priority: filters.priority }),
      ...(filters.type && { type: filters.type }),
      ...(filters.userId && { userId: filters.userId }),
      ...(filters.assignedToUserId && { assignedToUserId: filters.assignedToUserId }),
      ...(filters.unassignedOnly && { assignedToUserId: null }),
      ...(filters.slaBreachedOnly && { slaBreached: true }),
      ...((filters.from || filters.to) && {
        createdAt: {
          ...(filters.from && { gte: filters.from }),
          ...(filters.to && { lte: filters.to }),
        },
      }),
      ...(filters.search && {
        OR: [
          { ticketNumber: { contains: filters.search, mode: 'insensitive' } },
          { subject: { contains: filters.search, mode: 'insensitive' } },
          { description: { contains: filters.search, mode: 'insensitive' } },
          { user: { name: { contains: filters.search, mode: 'insensitive' } } },
          { user: { phone: { contains: filters.search } } },
        ],
      }),
    };

    const sortBy = filters.sortBy ?? 'updatedAt';
    const sortDir = filters.sortDir ?? 'desc';

    const [tickets, total] = await Promise.all([
      prisma.supportTicket.findMany({
        where,
        include: listInclude,
        orderBy: { [sortBy]: sortDir },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.supportTicket.count({ where }),
    ]);

    return {
      tickets,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Full ticket for the desk: the whole thread including internal notes, the
   * audit trail, and enough of the customer's history to answer "who is this"
   * without leaving the page.
   */
  static async getTicketById(ticketId: string) {
    const ticket = await prisma.supportTicket.findUnique({
      where: { id: ticketId },
      include: {
        ...listInclude,
        messages: {
          where: { isDeleted: false },
          orderBy: { createdAt: 'asc' },
          include: { sender: { select: { id: true, name: true, role: true } } },
        },
        events: {
          orderBy: { createdAt: 'asc' },
          include: { actor: { select: { id: true, name: true, role: true } } },
        },
        attachments: {
          orderBy: { createdAt: 'asc' },
          include: { uploadedBy: { select: { id: true, name: true } } },
        },
      },
    });
    if (!ticket) throw new NotFoundError('Ticket not found');

    const [profile, ticketCount] = await Promise.all([
      prisma.patientProfile.findUnique({
        where: { userId: ticket.userId },
        select: { id: true, dob: true, gender: true, bloodGroup: true, _count: { select: { bookings: true, doctorBookings: true, nursingRequests: true } } },
      }),
      prisma.supportTicket.count({ where: { userId: ticket.userId } }),
    ]);

    return {
      ...ticket,
      customer: {
        ...ticket.user,
        patientProfileId: profile?.id ?? null,
        dob: profile?.dob ?? null,
        gender: profile?.gender ?? null,
        bloodGroup: profile?.bloodGroup ?? null,
        totalBookings:
          (profile?._count.bookings ?? 0) +
          (profile?._count.doctorBookings ?? 0) +
          (profile?._count.nursingRequests ?? 0),
        totalTickets: ticketCount,
      },
      slaRemainingMs: TicketSlaService.remainingMs(ticket.slaDueAt),
      bookingReference: ticket.bookingId ? await bookingReferenceById(ticket.bookingId) : null,
    };
  }

  /**
   * Legacy admin update — status and/or a single reply.
   *
   * Kept so the existing admin panel keeps working while it migrates, but it
   * routes through the new write paths so a reply posted the old way still
   * lands in the thread and still moves the SLA.
   */
  static async updateTicket(
    ticketId: string,
    data: { status?: TicketStatus; adminResponse?: string },
    actorUserId?: string
  ) {
    const existing = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
    if (!existing) throw new NotFoundError('Ticket not found');

    if (data.adminResponse) {
      await this.postAgentMessage(actorUserId ?? existing.userId, ticketId, {
        body: data.adminResponse,
        label: 'Resolution Update',
      });
    }
    if (data.status) {
      await this.changeStatus(actorUserId ?? null, ticketId, data.status);
    }

    return prisma.supportTicket.findUnique({ where: { id: ticketId }, include: listInclude });
  }

  /** Attaches a file to a ticket after the fact (admin rail, app detail page). */
  static async addAttachment(
    actorUserId: string,
    ticketId: string,
    file: { fileKey: string; fileName: string; mimeType?: string; sizeBytes?: number }
  ) {
    const ticket = await prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: { id: true, ticketNumber: true, subject: true, userId: true, assignedToUserId: true },
    });
    if (!ticket) throw new NotFoundError('Ticket not found');

    const attachment = await prisma.ticketAttachment.create({
      data: { ticketId, ...file, uploadedById: actorUserId },
      include: { uploadedBy: { select: { id: true, name: true } } },
    });

    await prisma.ticketEvent.create({
      data: {
        ticketId,
        actorUserId,
        type: TicketEventType.ATTACHMENT_ADDED,
        toValue: file.fileName,
      },
    });

    TicketNotifyService.emitTicketUpdate(ticketId, { id: ticketId, attachmentAdded: attachment });
    await TicketNotifyService.dispatch(
      TicketNotificationEvent.ATTACHMENT_ADDED,
      {
        ticketId,
        ticketNumber: ticket.ticketNumber,
        subject: ticket.subject,
        ownerUserId: ticket.userId,
        assignedToUserId: ticket.assignedToUserId,
        actorUserId,
      },
      {
        title: `New attachment — ${ticket.ticketNumber}`,
        body: file.fileName,
      }
    );

    return attachment;
  }

  /**
   * Guard for every per-ticket desk endpoint.
   *
   * An agent reaches only the tickets assigned to them — not a colleague's,
   * and not one sitting unassigned. Dispatching work is an admin's job, so an
   * agent with a guessed ticket id gets nothing.
   */
  static async assertCanAccess(userId: string, role: Role, ticketId: string) {
    if (role === Role.ADMIN) return;
    const ticket = await prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: { assignedToUserId: true, userId: true },
    });
    if (!ticket) throw new NotFoundError('Ticket not found');
    if (role === Role.SUPPORT_AGENT) {
      if (ticket.assignedToUserId !== userId) {
        throw new ForbiddenError('This ticket is not assigned to you.');
      }
      return;
    }
    if (ticket.userId !== userId) throw new ForbiddenError('You cannot access this ticket.');
  }
}

export default TicketsService;
