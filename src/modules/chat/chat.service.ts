import { withChatNotificationLock, deleteReadChatNotifications, emitChatNotificationsCleared } from '../notifications/chat-notifications';
import { hasActiveProviderChatRelationship, CHAT_LOCKED_REASON } from '../../utils/home-care-contact-policy';
import prisma from '../../utils/prisma';
import { ForbiddenError } from '../../utils/errors';
import { Role } from '@prisma/client';
import logger from '../../utils/logger';
import { getIO } from '../../config/socket';
import { NotificationsService } from '../notifications/notifications.service';

/** The two user ids allowed inside a chat room. */
export interface RoomParticipants {
  staffUserId: string | null;
  patientUserId: string | null;
}

/**
 * Resolves a room to the *user* ids on each side.
 *
 * `ChatRoom.staffProfileId` and `ChatRoom.patientId` are profile ids, while
 * callers are authenticated as users, so both are walked back to their `User`.
 */
export async function getRoomParticipants(roomId: string): Promise<RoomParticipants | null> {
  const room = await prisma.chatRoom.findUnique({
    where: { id: roomId },
    select: {
      patientId: true, staffProfileId: true,
      staffProfile: { select: { userId: true, staffType: true } },
      patient: { select: { userId: true } },
    },
  });
  if (!room) return null;
  if (!await hasActiveProviderChatRelationship(room.patientId, room.staffProfileId)) return null;
  return {
    staffUserId: room.staffProfile?.userId ?? null,
    patientUserId: room.patient?.userId ?? null,
  };
}

export function isParticipant(participants: RoomParticipants, userId: string): boolean {
  return participants.staffUserId === userId || participants.patientUserId === userId;
}

/**
 * Persists a chat message and fans it out to whoever is currently connected.
 *
 * This is the single write path for chat: both the socket gateway and the REST
 * endpoint call it, so a message sent over HTTP still reaches a live client
 * instantly, and a message sent over the socket is still durable. Delivery
 * never depends on the *recipient* being online — the row is committed either
 * way and shows up the next time they open the thread.
 */
export async function persistAndBroadcastMessage(params: {
  roomId: string;
  senderId: string;
  senderRole: Role;
  message: string;
  mediaUrl?: string;
  locationLat?: number;
  locationLng?: number;
  localId?: string;
  participants: RoomParticipants;
}) {
  const {
    roomId, senderId, senderRole, message, mediaUrl,
    locationLat, locationLng, localId, participants,
  } = params;

  // Revalidate at the write boundary; an already joined socket is not authority.
  const current = await getRoomParticipants(roomId);
  if (!current || !isParticipant(current, senderId)) throw new ForbiddenError(CHAT_LOCKED_REASON);
  const saved = await prisma.chatMessage.create({
    data: {
      chatRoomId: roomId,
      senderId,
      senderType: senderRole,
      message: message || '',
      mediaUrl,
      locationLat,
      locationLng,
    },
  });

  const lastMessage = message || (mediaUrl ? '[Media]' : '[Location]');
  const lastMessageTime = new Date();

  await prisma.chatRoom.update({
    where: { id: roomId },
    data: {
      lastMessage,
      lastMessageTime,
      ...(senderRole === Role.STAFF
        ? { unreadCountPatient: { increment: 1 } }
        : { unreadCountStaff: { increment: 1 } }),
    },
  });

  // Fan-out is best effort: the message is already committed, so a socket
  // problem must never fail the caller's send.
  try {
    const chatNamespace = getIO().of('/chat');
    chatNamespace.to(roomId).emit('receive_message', { ...saved, localId });

    const inboxPayload = { roomId, lastMessage, lastMessageTime };
    for (const participantId of [participants.staffUserId, participants.patientUserId]) {
      if (participantId) chatNamespace.to(participantId).emit('inbox_updated', inboxPayload);
    }
  } catch (err: any) {
    logger.error(`Chat broadcast failed for room ${roomId}: ${err.message}`);
  }

  // Push the message to whoever did not send it. Sockets only reach an app that
  // is open and connected, so without this a backgrounded recipient never
  // learned a message had arrived — which is what made chat feel dead outside
  // the one screen.
  void notifyChatRecipient({
    messageId: saved.id,
    roomId,
    senderId,
    senderRole,
    message: lastMessage,
    participants,
  });

  return saved;
}

/** Sends the new-message push to the participant who did not send it. */
async function notifyChatRecipient(params: {
  messageId: string;
  roomId: string;
  senderId: string;
  senderRole: Role;
  message: string;
  participants: RoomParticipants;
}): Promise<void> {
  const { roomId, messageId, senderId, senderRole, message, participants } = params;
  try {
    const recipientUserId =
      senderRole === Role.STAFF ? participants.patientUserId : participants.staffUserId;
    if (!recipientUserId || recipientUserId === senderId) return;

    // Pull the avatar and role in the same query. Only staff carry a
    // profile picture; a patient has none, so the recipient app falls back to
    // an initial rather than showing a broken image.
    const sender = await prisma.user.findUnique({
      where: { id: senderId },
      select: {
        name: true,
        staffProfile: {
          select: {
            profilePicUrl: true,
            staffType: true,
            doctorProfile: { select: { speciality: { select: { name: true } } } },
          },
        },
      },
    });

    const senderName = sender?.name || (senderRole === Role.STAFF ? 'Your provider' : 'Patient');
    const staff = sender?.staffProfile;
    const senderAvatar = staff?.profilePicUrl ?? '';
    const senderSubtitle =
      staff?.doctorProfile?.speciality?.name ??
      (staff?.staffType
        ? staff.staffType.charAt(0) + staff.staffType.slice(1).toLowerCase()
        : '');

    // `data` carries everything the app needs to open the right thread straight
    // from the notification, without another round trip. Values must be
    // strings — FCM rejects a data payload containing anything else.
    await NotificationsService.sendCustomNotification(
      recipientUserId,
      {
        type: 'CHAT_MESSAGE',
        roomId,
        messageId,
        senderId,
        senderName,
        senderRole: String(senderRole),
        senderAvatar,
        senderSubtitle,
      },
      'high',
      '600s',
      { title: senderName, body: message.slice(0, 120) }
    );
  } catch (err: any) {
    logger.error(`Chat push for room ${roomId} failed: ${err.message}`);
  }
}

/** Marks messages read and clears the reader's unread counter. */
export async function markMessagesRead(params: {
  roomId: string;
  userId: string;
  role: Role;
  messageIds: string[];
  participants: RoomParticipants;
}) {
  const { roomId, userId, role, messageIds, participants } = params;

  if (!isParticipant(participants,userId)) throw new ForbiddenError('You do not have access to this conversation.');
  const removed = await withChatNotificationLock(roomId, async tx => {
    await tx.chatMessage.updateMany({
      where:{id:{in:messageIds},chatRoomId:roomId,senderId:{not:userId}},data:{isRead:true},
    });
    const unread = await tx.chatMessage.count({where:{chatRoomId:roomId,senderId:{not:userId},isRead:false,isDeleted:false}});
    await tx.chatRoom.update({where:{id:roomId},data:role===Role.STAFF?{unreadCountStaff:unread}:{unreadCountPatient:unread}});
    return deleteReadChatNotifications(tx,userId,roomId);
  });
  emitChatNotificationsCleared(userId,roomId,removed);

  try {
    getIO().of('/chat').to(roomId).emit('messages_read', { roomId, messageIds });
  } catch (err: any) {
    logger.error(`Chat read-receipt broadcast failed for room ${roomId}: ${err.message}`);
  }
}
