import { Server, Socket } from 'socket.io';
import logger from '../../../utils/logger';
import { socketAuthMiddleware, AuthenticatedSocketUser } from '../../../middleware/socket.middleware';
import {
  getRoomParticipants,
  isParticipant,
  markMessagesRead,
  persistAndBroadcastMessage,
} from '../../chat/chat.service';

export function initializeChatGateway(io: Server) {
  // Define a namespace for chat to keep it separate from other Socket.io events
  const chatNamespace = io.of('/chat');

  //authentication middleware to the chat namespace
  chatNamespace.use(socketAuthMiddleware);

  chatNamespace.on('connection', (socket: Socket) => {
    // The user data is attached by the socketAuthMiddleware to socket.data.user
    const user = socket.data.user as AuthenticatedSocketUser;

    logger.info(`User connected to chat: ${socket.id} (UserId: ${user?.id || 'unknown'})`);

    // Every socket joins a room named after its own user id. `inbox_updated` is
    // addressed to that room, so without this the inbox event was emitted into
    // a room nobody had ever joined and silently went nowhere.
    if (user?.id) socket.join(user.id);

    // Join a specific chat room
    socket.on('join_room', async (data: { roomId: string }) => {
      const roomId = data?.roomId;
      if (!roomId || !user?.id) return;

      // Rooms carry medical conversations, so membership is enforced here —
      // otherwise any authenticated account could join an arbitrary room id and
      // receive every message broadcast into it.
      try {
        const participants = await getRoomParticipants(roomId);
        if (!participants || !isParticipant(participants, user.id)) {
          logger.warn(`Socket ${socket.id} (user ${user.id}) denied join for room ${roomId}`);
          socket.emit('error', { code:'CHAT_LOCKED', roomId, message: 'Chat is locked because there is no active booking with this patient.' });
          return;
        }

        socket.join(roomId);
        socket.emit('room_joined', { roomId });
        logger.info(`Socket ${socket.id} joined room ${roomId}`);
      } catch (error) {
        logger.error(`Unable to authorize chat room: ${(error as Error).message}`);
        socket.emit('error', {message:'Unable to load this conversation. Please retry.'});
      }
    });

    socket.on('leave_room', (data: { roomId: string }) => {
      const roomId = data?.roomId;
      if (roomId) socket.leave(roomId);
    });

    // sending a message
    socket.on('send_message', async (data: { roomId: string, message: string, mediaUrl?: string, locationLat?: number, locationLng?: number, localId?: string }) => {
      const { roomId, message, mediaUrl, locationLat, locationLng, localId } = data || ({} as any);

      if (!user?.id || !roomId || (!message && !mediaUrl && locationLat === undefined)) {
         socket.emit('error', { message: 'Invalid message payload or unauthenticated', localId });
         return;
      }

      try {
        const participants = await getRoomParticipants(roomId);
        if (!participants || !isParticipant(participants, user.id)) {
          socket.emit('error', { code:'CHAT_LOCKED', roomId, message: 'Chat is locked because there is no active booking with this patient.', localId });
          return;
        }

        // Shared with the REST endpoint so both transports persist, count
        // unread and fan out identically.
        await persistAndBroadcastMessage({
          roomId,
          senderId: user.id,
          senderRole: user.role,
          message: message || '',
          mediaUrl,
          locationLat,
          locationLng,
          localId,
          participants,
        });

      } catch (err) {
        logger.error(`Error saving chat message: ${(err as Error).message}`);
        socket.emit('error', { message: 'Failed to send message', localId });
      }
    });

    socket.on('read_receipt', async (data: { roomId: string, messageIds: string[] }) => {
      const { roomId, messageIds } = data || ({} as any);
      if (!roomId || !messageIds || !messageIds.length || !user?.id) return;

      try {
        const participants = await getRoomParticipants(roomId);
        if (!participants || !isParticipant(participants, user.id)) return;

        await markMessagesRead({
          roomId,
          userId: user.id,
          role: user.role,
          messageIds,
          participants,
        });

      } catch (err) {
        logger.error(`Error updating read receipts: ${(err as Error).message}`);
      }
    });

    socket.on('disconnect', () => {
      logger.info(`User disconnected from chat: ${socket.id}`);
    });
  });
}
