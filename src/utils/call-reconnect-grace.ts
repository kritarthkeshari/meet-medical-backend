/** A lost signaling transport is not a hang-up. Key by user, not socket ID,
 * because Socket.IO creates a new socket when a phone resumes/reconnects. */
export class CallReconnectGrace {
  private pending = new Map<string, { roomId: string; timer: NodeJS.Timeout }>();
  constructor(private readonly delayMs = 30_000) {}

  resume(roomId: string, userId: string): boolean {
    const key = JSON.stringify([roomId, userId]);
    const entry = this.pending.get(key);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    return true;
  }

  defer(roomId: string, userId: string, expired: () => Promise<void>): void {
    this.resume(roomId, userId);
    const key = JSON.stringify([roomId, userId]);
    const timer = setTimeout(() => {
      this.pending.delete(key);
      // Callback owns logging; callers must not create an unhandled rejection.
      void expired().catch(() => undefined);
    }, this.delayMs);
    timer.unref?.();
    this.pending.set(key, { roomId, timer });
  }

  hasRoom(roomId: string): boolean {
    return [...this.pending.values()].some(entry => entry.roomId === roomId);
  }

  end(roomId: string): void {
    for (const [key, entry] of this.pending) {
      if (entry.roomId === roomId) {
        clearTimeout(entry.timer);
        this.pending.delete(key);
      }
    }
  }
}
