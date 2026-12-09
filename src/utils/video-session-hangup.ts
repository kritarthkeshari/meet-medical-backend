import { Server, Socket } from 'socket.io';
import { CallReconnectGrace } from './call-reconnect-grace';

/** Synchronous terminal transition; transport disconnect after ack is harmless. */
export function signalVideoHangup(io: Server, socket: Socket, roomId: string,
  grace: CallReconnectGrace, ack?: (data: any) => void): boolean {
  if (!socket.data.videoSessionRooms?.has(roomId)) {
    ack?.({ ok: false });
    return false;
  }
  grace.end(roomId);
  socket.data.videoSessionRooms.delete(roomId);
  for (const peerId of io.sockets.adapter.rooms.get(roomId) ?? []) {
    io.sockets.sockets.get(peerId)?.data.videoSessionRooms?.delete(roomId);
  }
  socket.to(roomId).emit('user_left_video', { socketId: socket.id, reason: 'hangup' });
  ack?.({ ok: true });
  return true;
}
