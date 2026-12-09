import { signalVideoHangup } from '../../src/utils/video-session-hangup';
import { CallReconnectGrace } from '../../src/utils/call-reconnect-grace';

describe('explicit hangup vs connection loss', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  test.each(['doctor', 'patient'])('%s hangup immediately ends the remote session before ack/disconnect', (sender) => {
    const order: string[] = [];
    const peers: any[] = ['doctor', 'patient'].map(id => ({ id, data: { videoSessionRooms: new Set(['booking']) },
      to: () => ({ emit: (event: string, payload: any) => { expect(event).toBe('user_left_video'); expect(payload.reason).toBe('hangup'); order.push('remote-ended'); } }),
    }));
    const io: any = { sockets: { adapter: { rooms: new Map([['booking', new Set(['doctor', 'patient'])]]) }, sockets: new Map(peers.map(p => [p.id, p])) } };
    const grace = new CallReconnectGrace();
    const expired = jest.fn(async () => {});
    grace.defer('booking', 'doctor', expired);
    grace.defer('booking', 'patient', expired);
    const ack = jest.fn(() => {
      expect(peers.every(p => !p.data.videoSessionRooms.has('booking'))).toBe(true);
      order.push('acknowledged');
    });
    const socket = peers.find(p => p.id === sender);
    expect(signalVideoHangup(io, socket, 'booking', grace, ack)).toBe(true);
    expect(order).toEqual(['remote-ended', 'acknowledged']);
    expect(ack).toHaveBeenCalledWith({ ok: true });
    jest.advanceTimersByTime(30_000);
    expect(expired).not.toHaveBeenCalled();
    expect(signalVideoHangup(io, socket, 'booking', grace, ack)).toBe(false);
    expect(order.filter(item => item === 'remote-ended')).toHaveLength(1);
    expect(ack).toHaveBeenLastCalledWith({ ok: false });
  });
  test('nonparticipant cannot terminate another room', () => {
    const ack = jest.fn();
    const socket: any = { data: { videoSessionRooms: new Set() }, to: jest.fn() };
    expect(signalVideoHangup({} as any, socket, 'booking', new CallReconnectGrace(), ack)).toBe(false);
    expect(socket.to).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledWith({ ok: false });
  });
});
