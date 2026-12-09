import { Server as SocketServer, Socket } from 'socket.io';
import { Role } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { TicketsService } from './tickets.service';
import { ticketRoom, userTicketRoom, DESK_ROOM } from './ticket-notify.service';
import { canWatch, type Permissions } from '../access-control/modules';

/**
 * Live ticket conversations.
 *
 * The socket is a delivery channel, not a second write path: `ticket:send`
 * routes straight into the same service methods the REST endpoints call, so a
 * message typed in a live thread is persisted, audited and notified
 * identically to one posted over HTTP — and a client with a dead socket loses
 * nothing but the instant echo.
 *
 * `socket.data.user` is populated by `socketAuthMiddleware` before any of this
 * runs, so every handler already knows who is speaking.
 */
/**
 * Who is currently looking at a ticket thread.
 *
 * Derived from live room membership rather than a stored flag, so it cannot go
 * stale: a browser that crashes or a phone that loses signal drops out of the
 * room and disappears from presence on the next emit, with nothing to clean up.
 */
async function presenceFor(io: SocketServer, ticketId: string) {
  const room = io.sockets.adapter.rooms.get(ticketRoom(ticketId));
  const viewers: Array<{ userId: string; role: Role; name?: string }> = [];

  if (room) {
    for (const socketId of room) {
      const member = io.sockets.sockets.get(socketId);
      const user = (member?.data as any)?.user as { id: string; role: Role } | undefined;
      if (!user?.id) continue;
      if (viewers.some((v) => v.userId === user.id)) continue;
      viewers.push({ userId: user.id, role: user.role });
    }
  }

  return {
    ticketId,
    viewers,
    customerOnline: viewers.some((v) => v.role === Role.PATIENT || v.role === Role.STAFF),
    agentOnline: viewers.some((v) => v.role === Role.ADMIN || v.role === Role.SUPPORT_AGENT),
  };
}

/** Tells everyone in a thread who is currently in it. */
async function broadcastPresence(io: SocketServer, ticketId: string): Promise<void> {
  try {
    io.to(ticketRoom(ticketId)).emit('ticket:presence', await presenceFor(io, ticketId));
  } catch (err) {
    logger.debug(`ticket presence broadcast failed: ${(err as Error).message}`);
  }
}

export function initializeTicketGateway(io: SocketServer): void {
  io.on('connection', (socket: Socket) => {
    const user = (socket.data as any)?.user as
      | { id: string; role: Role; access?: { permissions: Permissions } }
      | undefined;
    if (!user?.id) return;
    // Team members whose role includes Tickets work the desk like an admin.
    const onDesk = user.role === Role.ADMIN || user.role === Role.SUPPORT_AGENT || canWatch(user, 'support');

    // Personal channel for badges and "assigned to you" toasts.
    socket.join(userTicketRoom(user.id));

    // The shared queue channel, for anyone who works the desk.
    if (onDesk) {
      socket.join(DESK_ROOM);
    }

    /**
     * Opening a thread. Membership is checked here rather than trusted from
     * the client: joining a room you cannot read would leak every subsequent
     * message on it.
     */
    socket.on('ticket:join', async (ticketId: string, ack?: (ok: boolean) => void) => {
      try {
        if (typeof ticketId !== 'string' || !ticketId) return ack?.(false);

        const ticket = await prisma.supportTicket.findUnique({
          where: { id: ticketId },
          select: { id: true, userId: true, assignedToUserId: true },
        });
        if (!ticket) return ack?.(false);

        const isOwner = ticket.userId === user.id;
        if (!isOwner && !onDesk) return ack?.(false);


        socket.join(ticketRoom(ticketId));
        ack?.(true);
        logger.info(`[tickets] ${user.role} ${user.id} joined ${ticketId}`);

        // Tell the room someone arrived, and tell the arriver who is already
        // here — otherwise the first person in sees nobody until the second
        // one moves.
        await broadcastPresence(io, ticketId);

        // The customer showing up *is* the answer to "waiting for user". A
        // desk that still reads WAITING_FOR_USER while the customer is sat in
        // the thread is lying to the agent, and previously only an actual
        // message cleared it.
        if (isOwner) await TicketsService.clearWaitingOnCustomerPresence(ticketId, user.id);
      } catch (err) {
        logger.error(`ticket:join failed: ${(err as Error).message}`);
        ack?.(false);
      }
    });

    socket.on('ticket:leave', async (ticketId: string) => {
      if (typeof ticketId !== 'string' || !ticketId) return;
      socket.leave(ticketRoom(ticketId));
      await broadcastPresence(io, ticketId);
    });

    // Closing a tab or losing signal must clear presence the same way an
    // explicit leave does. `disconnecting` still has the rooms attached;
    // `disconnect` does not.
    socket.on('disconnecting', () => {
      for (const room of socket.rooms) {
        // Only per-ticket rooms. `ticket_user_*` and `ticket_desk` share the
        // prefix but are not threads and have no presence.
        if (!room.startsWith('ticket_')) continue;
        if (room === DESK_ROOM || room.startsWith('ticket_user_')) continue;
        const ticketId = room.slice('ticket_'.length);
        // Defer past this tick so the socket has actually left the room.
        setImmediate(() => void broadcastPresence(io, ticketId));
      }
    });

    /**
     * Sending from a live thread. The service decides which side the message
     * is from based on who owns the ticket — a client cannot claim to be the
     * agent by setting a flag.
     */
    socket.on(
      'ticket:send',
      async (
        payload: { ticketId: string; body: string; attachmentUrls?: string[]; internal?: boolean },
        ack?: (result: { ok: boolean; error?: string }) => void
      ) => {
        try {
          const { ticketId, body } = payload ?? {};
          if (!ticketId || !body?.trim()) {
            return ack?.({ ok: false, error: 'Message cannot be empty.' });
          }

          const ticket = await prisma.supportTicket.findUnique({
            where: { id: ticketId },
            select: { userId: true },
          });
          if (!ticket) return ack?.({ ok: false, error: 'Ticket not found.' });

          if (ticket.userId === user.id) {
            await TicketsService.postUserMessage(user.id, ticketId, {
              body: body.trim(),
              attachmentUrls: payload.attachmentUrls,
            });
          } else {
            await TicketsService.assertCanAccess(user.id, user.role, ticketId);
            await TicketsService.postAgentMessage(user.id, ticketId, {
              body: body.trim(),
              attachmentUrls: payload.attachmentUrls,
              internal: payload.internal === true,
            });
          }

          // The service already broadcast the saved message to the room; the
          // ack just tells the sender their optimistic bubble is now real.
          ack?.({ ok: true });
        } catch (err) {
          logger.error(`ticket:send failed: ${(err as Error).message}`);
          ack?.({ ok: false, error: (err as Error).message });
        }
      }
    );

    /** Typing indicator — transient, never persisted. */
    socket.on('ticket:typing', (payload: { ticketId: string; isTyping: boolean }) => {
      if (!payload?.ticketId) return;
      logger.info(`[tickets] typing event from ${user.role} (${user.id}) for ticket ${payload.ticketId}: isTyping=${payload.isTyping}`);
      socket.to(ticketRoom(payload.ticketId)).emit('ticket:typing', {
        ticketId: payload.ticketId,
        userId: user.id,
        isTyping: Boolean(payload.isTyping),
      });
    });

    socket.on('ticket:read', async (ticketId: string) => {
      try {
        if (typeof ticketId !== 'string' || !ticketId) return;
        const ticket = await prisma.supportTicket.findUnique({
          where: { id: ticketId },
          select: { userId: true },
        });
        if (!ticket) return;

        if (ticket.userId === user.id) {
          await TicketsService.markReadByUser(user.id, ticketId);
        } else if (onDesk) {
          await TicketsService.markReadByAgent(ticketId);
        }
        socket.to(ticketRoom(ticketId)).emit('ticket:read', { ticketId, by: user.id });
      } catch (err) {
        logger.debug(`ticket:read failed: ${(err as Error).message}`);
      }
    });
  });

  logger.info('Ticket gateway initialized');
}

export default initializeTicketGateway;
