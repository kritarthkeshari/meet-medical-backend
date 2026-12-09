import { Server as SocketServer, Socket } from 'socket.io';
import { Role } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { onProviderLocationLost } from '../admin-notifications/admin-notifications.hooks';
import { canWatch, type Permissions } from '../access-control/modules';

/**
 * The live side of "Where is Provider".
 *
 * Every GPS fix a provider sends — over the tracking socket or the HTTP
 * fallback — passes through `cacheStaffLocation`, which hands it here first.
 * This keeps the latest fix and a short trail per provider in memory, and
 * streams positions to the admins who have the map open.
 *
 * Deliberately independent of Redis: Redis is the dispatch cache and is allowed
 * to be down; the admin map should still move when it is.
 *
 * Three things keep it cheap:
 *  - positions are only streamed while at least one admin is watching;
 *  - each provider's stream is throttled to one update a second (latest wins);
 *  - the database is written at most every 30 seconds per provider.
 *
 * Single-process by design, like the rest of the socket layer here: the trail
 * lives in this server's memory and starts empty after a restart.
 */

export const PROVIDER_MAP_ROOM = 'provider-map:admins';

export interface LiveFix {
  lat: number;
  lng: number;
  heading: number;
  speed: number;
  accuracy: number;
  /// When the server received it (device clocks drift; this one is comparable).
  at: number;
}

const fixes = new Map<string, LiveFix>();
const trails = new Map<string, { lat: number; lng: number; at: number }[]>();

const TRAIL_WINDOW_MS = 60 * 60 * 1000;
const TRAIL_MAX_POINTS = 240;
const EMIT_EVERY_MS = 1000;
const PERSIST_EVERY_MS = 30 * 1000;

let io: SocketServer | null = null;
const pendingEmit = new Map<string, NodeJS.Timeout>();
const lastEmitAt = new Map<string, number>();
const dirty = new Set<string>();
const bootedAt = Date.now();

const watching = () => (io?.sockets.adapter.rooms.get(PROVIDER_MAP_ROOM)?.size ?? 0) > 0;

function metres(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(h));
}

/// A position from a provider's device. Never throws: it runs inside the
/// provider's location update, which must not fail because of the admin map.
export function recordProviderFix(
  userId: string,
  payload: { lat: number; lng: number; heading?: number; speed?: number; accuracy?: number },
) {
  try {
    const { lat, lng } = payload;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
    // (0, 0) is what an unset GPS reading looks like, not a place in the Gulf of Guinea.
    if (lat === 0 && lng === 0) return;

    const fix: LiveFix = {
      lat,
      lng,
      heading: Number(payload.heading) || 0,
      speed: Number(payload.speed) || 0,
      accuracy: Number(payload.accuracy) || 0,
      at: Date.now(),
    };
    fixes.set(userId, fix);
    dirty.add(userId);

    // A trail point when the provider has moved, or every 30s while still, so a
    // stationary provider does not fill the trail with one spot.
    const trail = trails.get(userId) ?? [];
    const last = trail[trail.length - 1];
    if (!last || metres(last, fix) >= 8 || fix.at - last.at >= 30_000) {
      trail.push({ lat, lng, at: fix.at });
      const cutoff = fix.at - TRAIL_WINDOW_MS;
      while (trail.length && (trail[0].at < cutoff || trail.length > TRAIL_MAX_POINTS)) trail.shift();
      trails.set(userId, trail);
    }

    if (watching()) scheduleEmit(userId);
  } catch (error) {
    logger.warn(`[provider-map] Could not record a fix for ${userId}: ${(error as Error).message}`);
  }
}

function scheduleEmit(userId: string) {
  if (pendingEmit.has(userId)) return;
  const wait = Math.max(0, EMIT_EVERY_MS - (Date.now() - (lastEmitAt.get(userId) ?? 0)));
  pendingEmit.set(
    userId,
    setTimeout(() => {
      pendingEmit.delete(userId);
      const fix = fixes.get(userId);
      if (!fix || !io) return;
      lastEmitAt.set(userId, Date.now());
      io.to(PROVIDER_MAP_ROOM).emit('admin:provider:location', { userId, ...fix, at: new Date(fix.at).toISOString() });
    }, wait),
  );
}

export function liveFixFor(userId: string): LiveFix | null {
  return fixes.get(userId) ?? null;
}

export function trailFor(userId: string) {
  const cutoff = Date.now() - TRAIL_WINDOW_MS;
  return (trails.get(userId) ?? []).filter((p) => p.at >= cutoff).map((p) => ({ lat: p.lat, lng: p.lng, at: new Date(p.at).toISOString() }));
}

// ── Presence and jobs ────────────────────────────────────────────────────────
//
// Availability is switched from several places (the tracking socket, each
// provider type's HTTP toggle, a dropped connection), and jobs change status
// from several more. Rather than hook every one, the hub notices changes: a
// nudge from the places that know (debounced), plus a sweep every 15 seconds
// while someone is watching. The map is told which providers changed and
// refetches just those rows, so its view always comes from one query.

const nudges = new Map<string, NodeJS.Timeout>();

/// Something about this provider may have changed (online, offline, job status).
export function providerChanged(userId: string) {
  if (!io || !watching()) return;
  const existing = nudges.get(userId);
  if (existing) clearTimeout(existing);
  nudges.set(
    userId,
    // Callers often nudge just before committing the change itself.
    setTimeout(() => {
      nudges.delete(userId);
      io?.to(PROVIDER_MAP_ROOM).emit('admin:provider:changed', { userIds: [userId] });
    }, 1500),
  );
}

const ACTIVE_SERVICE = ['ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] as const;
const ACTIVE_NURSING = ['NURSE_ASSIGNED', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] as const;

let lastSignature = new Map<string, string>();

/// A fingerprint of what the map shows per provider, apart from position.
async function presenceSignatures() {
  const [online, services, nursing] = await Promise.all([
    prisma.staffProfile.findMany({ where: { isOnline: true }, select: { userId: true } }),
    prisma.serviceBooking.findMany({
      where: { staffId: { not: null }, status: { in: [...ACTIVE_SERVICE] } },
      select: { id: true, status: true, staff: { select: { userId: true } } },
    }),
    prisma.nursingRequest.findMany({
      where: { nurseId: { not: null }, status: { in: [...ACTIVE_NURSING] } },
      select: { id: true, status: true, nurse: { select: { userId: true } } },
    }),
  ]);

  const sig = new Map<string, string>();
  for (const s of online) sig.set(s.userId, 'online');
  for (const b of services) {
    const uid = b.staff?.userId;
    if (uid) sig.set(uid, `${sig.get(uid) ?? 'offline'}|${b.id}:${b.status}`);
  }
  for (const r of nursing) {
    const uid = r.nurse?.userId;
    if (uid) sig.set(uid, `${sig.get(uid) ?? 'offline'}|${r.id}:${r.status}`);
  }
  return sig;
}

async function sweep() {
  if (!io || !watching()) {
    lastSignature = new Map();
    return;
  }
  const next = await presenceSignatures();
  if (lastSignature.size || next.size) {
    const changed = new Set<string>();
    for (const [uid, s] of next) if (lastSignature.get(uid) !== s) changed.add(uid);
    for (const uid of lastSignature.keys()) if (!next.has(uid)) changed.add(uid);
    if (changed.size) io.to(PROVIDER_MAP_ROOM).emit('admin:provider:changed', { userIds: [...changed] });
  }
  lastSignature = next;
}

// ── Persistence ─────────────────────────────────────────────────────────────

async function persist() {
  if (!dirty.size) return;
  const ids = [...dirty];
  dirty.clear();
  for (const userId of ids) {
    const fix = fixes.get(userId);
    if (!fix) continue;
    await prisma.staffProfile
      .updateMany({ where: { userId }, data: { latitude: fix.lat, longitude: fix.lng, lastLocationAt: new Date(fix.at) } })
      .catch((error) => {
        dirty.add(userId);
        logger.warn(`[provider-map] Could not store the position of ${userId}: ${(error as Error).message}`);
      });
  }
}

// ── Location lost during a trip ─────────────────────────────────────────────
//
// A provider on the way to a patient whose app stops reporting is the case an
// admin most needs to hear about: the patient's map has frozen and nobody knows
// where the provider is. Only ON_THE_WAY counts — at the patient's door a still
// phone is expected — and only after the server has been up long enough to
// have heard from them, so a restart does not raise one for every trip.

const LOST_AFTER_MS = 3 * 60 * 1000;

async function checkLostLocations() {
  if (Date.now() - bootedAt < LOST_AFTER_MS + 60_000) return;

  const trips = await prisma.serviceBooking.findMany({
    where: { status: 'ON_THE_WAY', staffId: { not: null } },
    select: {
      id: true,
      updatedAt: true,
      staff: { select: { userId: true, lastLocationAt: true, user: { select: { name: true } } } },
    },
  });

  const now = Date.now();
  for (const trip of trips) {
    const staff = trip.staff;
    if (!staff) continue;
    const lastFix = fixes.get(staff.userId)?.at ?? staff.lastLocationAt?.getTime() ?? null;
    // Never reported at all is a different problem (the app never shared); not this alert.
    if (!lastFix) continue;
    // The trip started recently and the first fix may still be on its way.
    if (now - trip.updatedAt.getTime() < LOST_AFTER_MS) continue;
    if (now - lastFix < LOST_AFTER_MS) continue;
    onProviderLocationLost({
      bookingId: trip.id,
      providerUserId: staff.userId,
      providerName: staff.user?.name ?? 'The provider',
      lastFixAt: new Date(lastFix),
    });
  }
}

// ── Wiring ──────────────────────────────────────────────────────────────────

const timers: NodeJS.Timeout[] = [];

export function initializeProviderMapHub(server: SocketServer) {
  io = server;

  io.on('connection', (socket: Socket) => {
    const user = (socket.data as { user?: { id: string; role: Role; access?: { permissions: Permissions } } }).user;

    // Joined on request, and only by an admin: provider positions are personal
    // data, and a room anyone could join would publish them.
    socket.on('admin:providers:watch', () => {
      if (!canWatch(user, 'providers')) {
        socket.emit('admin:providers:error', { message: 'Your role does not include the provider map.' });
        return;
      }
      socket.join(PROVIDER_MAP_ROOM);
      socket.emit('admin:providers:watching', { since: new Date().toISOString() });
    });
    socket.on('admin:providers:unwatch', () => {
      socket.leave(PROVIDER_MAP_ROOM);
    });
  });

  const every = (ms: number, fn: () => Promise<void>, label: string) => {
    const t = setInterval(() => {
      fn().catch((error) => logger.warn(`[provider-map] ${label} failed: ${(error as Error).message}`));
    }, ms);
    t.unref?.();
    timers.push(t);
  };
  every(15_000, sweep, 'presence sweep');
  every(PERSIST_EVERY_MS, persist, 'position flush');
  every(60_000, checkLostLocations, 'lost-location check');

  logger.info('Provider map hub initialised.');
}

export async function shutdownProviderMapHub() {
  timers.splice(0).forEach((t) => clearInterval(t));
  await persist().catch(() => undefined);
}
