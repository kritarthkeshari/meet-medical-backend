import { joinVideoSignalingRoom } from '../../src/utils/video-session-join';

function setup() {
  const members: any[] = [];
  const io: any = { in: () => ({ fetchSockets: async () => members }) };
  function peer(id: string, userId: string) {
    const socket: any = {
      id, data: { user: { id: userId } }, rooms: new Set(),
      join: async (room: string) => { socket.rooms.add(room); if (!members.includes(socket)) members.push(socket); },
      to: () => ({ emit: jest.fn() }),
    };
    const emit = jest.fn();
    socket.to = () => ({ emit });
    return { socket, emit };
  }
  return { io, peer };
}

describe('accepted call signaling join', () => {
  test.each([['doctor', 'patient'], ['patient', 'doctor']])('%s initiates and %s accepts with one offer initiator', async (caller, callee) => {
    const { io, peer } = setup();
    const first = peer('caller-socket', caller);
    const second = peer('accepted-socket', callee);
    const firstAck = jest.fn(), acceptAck = jest.fn();
    await joinVideoSignalingRoom(io, first.socket, 'booking', false, false, firstAck);
    expect(firstAck).toHaveBeenCalledWith(expect.objectContaining({ ok: true, peerId: null }));
    await joinVideoSignalingRoom(io, second.socket, 'booking', false, false, acceptAck);
    expect(acceptAck).toHaveBeenCalledWith(expect.objectContaining({ ok: true, peerId: 'caller-socket' }));
    expect(second.emit).toHaveBeenCalledTimes(1);
    expect(second.emit).toHaveBeenCalledWith('user_joined_video', expect.objectContaining({ socketId: 'accepted-socket' }));
    await joinVideoSignalingRoom(io, second.socket, 'booking', false, false, acceptAck);
    expect(second.emit).toHaveBeenCalledTimes(1);
  });
  test('a second socket for the same account is not a connected remote participant', async () => {
    const { io, peer } = setup();
    await joinVideoSignalingRoom(io, peer('one', 'patient').socket, 'booking', true, false);
    const ack = jest.fn();
    await joinVideoSignalingRoom(io, peer('two', 'patient').socket, 'booking', true, false, ack);
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ peerId: null, isVoiceOnly: true }));
  });
});
