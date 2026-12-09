import { Server as HttpServer } from 'http';
import { Server as SocketServer } from 'socket.io';
import logger from '../utils/logger';
import config from './index';
import prisma from '../utils/prisma';
import { requestPortal } from '../modules/access-control/portal-policy';

let io: SocketServer | null = null;

/**
 * Creates and stores the Socket.io server instance.
 * Must be called exactly once during server bootstrap.
 */
export function initializeSocket(httpServer: HttpServer): SocketServer {
  if (io) {
    logger.warn('Socket.io server already initialized — returning existing instance.');
    return io;
  }

  io = new SocketServer(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || config.CORS_ORIGINS.includes(origin)) return callback(null, true);
        const hostname = requestPortal({ origin });
        if (!hostname) return callback(null, false);
        prisma.adminPortal.findUnique({ where: { hostname }, select: { hostname: true } })
          .then((portal) => callback(null, Boolean(portal)))
          .catch(() => callback(null, false));
      },
      methods: ['GET', 'POST'],
      credentials: true
    },
    pingInterval: 25000,   // Keep-alive ping every 25s
    pingTimeout: 20000,    // Disconnect if no pong within 20s
    connectionStateRecovery: {
      maxDisconnectionDuration: 2 * 60 * 1000,
      skipMiddlewares: false, // 2 min recovery window
    },
  });

  logger.info('Socket.io server initialized successfully.');
  return io;
}

/**
 * Returns the Socket.io server instance.
 * Throws if called before initializeSocket().
 */
export function getIO(): SocketServer {
  if (!io) {
    throw new Error('Socket.io not initialized. Call initializeSocket(httpServer) first.');
  }
  return io;
}

export default getIO;

/** Revoke existing live subscriptions when a team role or its portals change. */
export async function disconnectTeamSockets(userIds: string[]): Promise<void> {
  const server = io;
  if (!server || !userIds.length) return;
  const ids = new Set(userIds);
  try {
    await Promise.all(['/', '/chat'].map(async (name) => {
      const sockets = await server.of(name).fetchSockets();
      for (const socket of sockets) {
        const user = socket.data.user;
        if (user?.role === 'TEAM_MEMBER' && ids.has(user.id)) socket.disconnect(true);
      }
    }));
  } catch (error) {
    logger.error(`Could not disconnect changed team sessions: ${(error as Error).message}`);
  }
}

/** Close live subscriptions for the superadmin whose password was reset. */
export async function disconnectAdminSockets(userId: string): Promise<void> {
  if (!io) return;
  try {
    await Promise.all(['/', '/chat'].map(async (name) => {
      const sockets = await io!.of(name).fetchSockets();
      for (const socket of sockets) {
        if (socket.data.user?.role === 'ADMIN' && socket.data.user.id === userId) socket.disconnect(true);
      }
    }));
  } catch (error) {
    logger.error(`Could not disconnect reset admin sessions: ${(error as Error).message}`);
  }
}
