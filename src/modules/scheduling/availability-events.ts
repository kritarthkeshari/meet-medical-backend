import type { Server as SocketServer } from 'socket.io';
import type { NextFunction, Request, Response } from 'express';
import logger from '../../utils/logger';

/**
 * Live availability: tells every open booking screen the moment an admin
 * opens or closes dates/slots, edits shifts, or changes a service's hours.
 *
 * Invalidate-then-refetch: the event says only *what* changed (kind, scope,
 * dates). Apps re-read the authoritative data over REST, so a dropped or
 * reordered event can never leave a phone believing something the server
 * would refuse — and the booking is re-checked on the server regardless.
 *
 * - Public, read-only namespace `/availability` (no auth: availability is
 *   public data, and patients browse before signing in). Clients cannot emit
 *   anything that is acted on.
 * - A monotonic `version` (boot time + counter) lets a client that reconnects
 *   or resumes tell whether it missed a change and resync once.
 * - Single API instance today. With more than one instance behind a load
 *   balancer, add the socket.io Redis adapter so an emit on one reaches
 *   sockets on all.
 */

export const AVAILABILITY_NAMESPACE = '/availability';
export const AVAILABILITY_EVENT = 'availability:changed';

export type AvailabilityKind = 'locks' | 'shifts' | 'service';

export interface AvailabilityChange {
  kind: AvailabilityKind;
  /** For locks: ALL | SERVICE_TYPE | NURSING_SERVICE | PROVIDER. */
  scope?: string | null;
  serviceType?: string | null;
  nursingServiceIds?: string[];
  staffProfileId?: string | null;
  fromDate?: string | null;
  toDate?: string | null;
}

let io: SocketServer | null = null;
let version = Date.now();

export const availabilityVersion = () => version;

export function initializeAvailabilityNamespace(server: SocketServer) {
  io = server;
  server.of(AVAILABILITY_NAMESPACE).on('connection', (socket) => {
    // So a reconnecting client can tell at once whether it missed something.
    socket.emit('availability:version', { version });
  });
}

/** Broadcasts a change to every open booking screen. Never throws. */
export function publishAvailabilityChange(change: AvailabilityChange) {
  version = Math.max(version + 1, Date.now());
  try {
    io?.of(AVAILABILITY_NAMESPACE).emit(AVAILABILITY_EVENT, { ...change, version, at: new Date().toISOString() });
  } catch (err) {
    logger.warn(`Availability broadcast failed: ${(err as Error).message}`);
  }
}

/**
 * Availability responses must never be served from a cache (browser, proxy or
 * CDN): a cached "open" slot is exactly the stale data this exists to prevent.
 */
export function noStore(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Availability-Version', String(version));
  next();
}
