import { homeCareContactAllowed } from '../../utils/home-care-contact-policy';
import { Request, Response } from 'express';
import { sendSuccess, sendError } from '../../utils/response.util';
import prisma from '../../utils/prisma';
import { Role } from '@prisma/client';
import {
  getRoomParticipants,
  isParticipant,
  markMessagesRead,
  persistAndBroadcastMessage,
} from './chat.service';

/** The two profile ids a chat room is keyed on, resolved from any booking type. */
interface BookingParties {
  patientId: string;
  staffProfileId: string;
}

/**
 * Resolves a booking id to its patient and assigned staff, whichever table it
 * lives in.
 *
 * Doctors book through `DoctorBooking`; the home-care partners book through
 * `ServiceBooking` (nurse/physiotherapist visits) or `NursingRequest` (nursing
 * plans). Only `DoctorBooking` used to be consulted here, so opening a chat
 * from a nursing booking failed outright with "Booking not found" and no room
 * was ever created — which is why nurse partners never saw patient threads.
 *
 * Returns null when the booking does not exist, and throws when it exists but
 * has no staff assigned yet (nothing to chat with).
 */
async function resolveBookingParties(bookingId: string): Promise<BookingParties | null> {
  const doctorBooking = await prisma.doctorBooking.findUnique({
    where: { id: bookingId },
    select: { patientId: true, doctor: { select: { staffProfileId: true } } },
  });
  if (doctorBooking) {
    if (!doctorBooking.doctor?.staffProfileId) {
      throw new Error('No doctor is assigned to this booking yet.');
    }
    return {
      patientId: doctorBooking.patientId,
      staffProfileId: doctorBooking.doctor.staffProfileId,
    };
  }

  const serviceBooking = await prisma.serviceBooking.findUnique({
    where: { id: bookingId },
    select: { patientId: true, staffId: true, status: true },
  });
  if (serviceBooking) {
    if (!homeCareContactAllowed(serviceBooking.status, serviceBooking.staffId)) {
      throw new Error('Accept this booking before contacting the patient.');
    }
    return { patientId: serviceBooking.patientId, staffProfileId: serviceBooking.staffId! };
  }

  const nursingRequest = await prisma.nursingRequest.findUnique({
    where: { id: bookingId },
    select: { patientId: true, nurseId: true, status: true },
  });
  if (nursingRequest) {
    if (!homeCareContactAllowed(nursingRequest.status, nursingRequest.nurseId)) {
      throw new Error('Accept this booking before contacting the patient.');
    }
    return { patientId: nursingRequest.patientId, staffProfileId: nursingRequest.nurseId! };
  }

  return null;
}

/** Authorises the caller against a room, returning its participants. */
async function authoriseRoom(req: Request, roomId: string) {
  const userId = (req.user as any)?.id as string | undefined;
  const participants = await getRoomParticipants(roomId);
  if (!participants || !userId || !isParticipant(participants, userId)) return null;
  return { participants, userId };
}

export class ChatController {
  /**
   * Fetch historical messages when a chat screen is opened via bookingId.
   *
   * Creates the room when it does not exist yet, so either side can start the
   * conversation. Previously an absent room returned no `roomId` at all, which
   * left the app unable to join the socket or send anything until the partner
   * happened to initiate first.
   */
  static async getMessagesByBooking(req: Request, res: Response) {
    try {
      const { bookingId } = req.query;
      if (!bookingId || typeof bookingId !== 'string') {
        throw new Error('bookingId is required as a query parameter');
      }

      const parties = await resolveBookingParties(bookingId);
      if (!parties) {
        throw new Error('Booking not found');
      }
      const { patientId, staffProfileId } = parties;

      // Authorisation: only the two people on this booking may read its chat.
      // These values were previously read and then never checked, leaving the
      // whole conversation history readable by any authenticated account.
      const userId = (req.user as any)?.id as string | undefined;
      const staffId = (req.user as any)?.staffId as string | undefined;
      const role = (req.user as any)?.role as Role | undefined;

      let authorised = false;
      if (role === Role.STAFF) {
        authorised = !!staffId && staffId === staffProfileId;
      } else if (userId) {
        const patient = await prisma.patientProfile.findUnique({
          where: { id: patientId },
          select: { userId: true },
        });
        authorised = patient?.userId === userId;
      }

      if (!authorised) {
        return sendError(res, 'You do not have access to this conversation.', 403);
      }

      // Find the corresponding chat room, creating it on first open.
      let chatRoom = await prisma.chatRoom.findFirst({
        where: { patientId, staffProfileId },
      });
      if (!chatRoom) {
        chatRoom = await prisma.chatRoom.create({ data: { patientId, staffProfileId } });
      }

      // Standard pagination
      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 50;
      const skip = (page - 1) * limit;

      const [messages, total] = await Promise.all([
        prisma.chatMessage.findMany({
          where: { chatRoomId: chatRoom.id },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.chatMessage.count({ where: { chatRoomId: chatRoom.id } })
      ]);

      sendSuccess(res, 'Chat messages fetched successfully', {
        roomId: chatRoom.id,
        messages: messages.reverse(),
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        }
      });
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  /**
   * Send a message over HTTP.
   *
   * The socket is the fast path, but it is not always available — flaky
   * networks, websocket-blocking proxies, a backgrounded app. Without this the
   * client had no way to send at all, so every message failed. Delivery does
   * not depend on the *recipient* being connected: the row is committed either
   * way and they pick it up whenever they next open the thread.
   */
  static async sendMessage(req: Request, res: Response) {
    try {
      const { roomId } = req.params;
      const { message, mediaUrl, locationLat, locationLng, localId } = req.body ?? {};

      if (!message && !mediaUrl && locationLat === undefined) {
        return sendError(res, 'A message, media or location is required.', 400);
      }

      const auth = await authoriseRoom(req, roomId);
      if (!auth) {
        return sendError(res, 'You do not have access to this conversation.', 403);
      }

      const saved = await persistAndBroadcastMessage({
        roomId,
        senderId: auth.userId,
        senderRole: ((req.user as any)?.role ?? Role.PATIENT) as Role,
        message: message ?? '',
        mediaUrl,
        locationLat,
        locationLng,
        localId,
        participants: auth.participants,
      });

      sendSuccess(res, 'Message sent successfully', saved, 201);
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  /** Mark messages as read over HTTP, for when the socket is unavailable. */
  static async markRead(req: Request, res: Response) {
    try {
      const { roomId } = req.params;
      const raw = req.body?.messageIds;
      const messageIds: string[] = Array.isArray(raw) ? raw.map(String) : [];
      if (messageIds.length === 0) {
        return sendError(res, 'messageIds is required.', 400);
      }

      const auth = await authoriseRoom(req, roomId);
      if (!auth) {
        return sendError(res, 'You do not have access to this conversation.', 403);
      }

      await markMessagesRead({
        roomId,
        userId: auth.userId,
        role: ((req.user as any)?.role ?? Role.PATIENT) as Role,
        messageIds,
        participants: auth.participants,
      });

      sendSuccess(res, 'Messages marked as read', { roomId, messageIds });
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }

  /**
   * Message history addressed by room rather than booking.
   *
   * A chat push notification carries only `roomId`, so opening the thread from
   * a notification had no way to load its history — the only history endpoint
   * required a bookingId.
   */
  static async getMessagesByRoom(req: Request, res: Response) {
    try {
      const { roomId } = req.params;
      const auth = await authoriseRoom(req, roomId);
      if (!auth) {
        return sendError(res, 'You do not have access to this conversation.', 403);
      }

      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 50;
      const skip = (page - 1) * limit;

      const [messages, total] = await Promise.all([
        prisma.chatMessage.findMany({
          where: { chatRoomId: roomId },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.chatMessage.count({ where: { chatRoomId: roomId } }),
      ]);

      sendSuccess(res, 'Chat messages fetched successfully', {
        roomId,
        messages: messages.reverse(),
        meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      });
    } catch (error: any) {
      sendError(res, error.message, 400);
    }
  }
}

