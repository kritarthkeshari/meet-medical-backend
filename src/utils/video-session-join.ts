import { Server, Socket } from 'socket.io';

/** Called only after the booking's participant authorization succeeds. */
export async function joinVideoSignalingRoom(
  io: Server, socket: Socket, roomId: string, isVoiceOnly: boolean,
  resumed: boolean, ack?: (data: any) => void,
) {
  const sessionRooms: Set<string> = socket.data.videoSessionRooms ?? new Set();
  const alreadyJoined = sessionRooms.has(roomId) && socket.rooms.has(roomId);
  sessionRooms.add(roomId);
  socket.data.videoSessionRooms = sessionRooms;
  await socket.join(roomId);
  const peers = (await io.in(roomId).fetchSockets()).filter(peer =>
    peer.id !== socket.id && peer.data?.user?.id !== socket.data.user.id &&
    peer.data.videoSessionRooms?.has(roomId));
  ack?.({ ok: true, roomId, peerId: peers[0]?.id ?? null, isVoiceOnly });
  if (!alreadyJoined) {
    // Only the existing peer creates the offer. Making both peers offer on
    // acceptance causes offer glare and neither side can apply the answer.
    socket.to(roomId).emit('user_joined_video', { socketId: socket.id, isVoiceOnly, resumed });
  }
  return { alreadyJoined, peerCount: peers.length };
}
