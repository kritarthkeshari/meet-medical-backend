import { isAdminSessionCurrent } from '../utils/admin-session';
import { Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import config from '../config';
import prisma from '../utils/prisma';
import logger from '../utils/logger';
import { assertTeamPortal, portalDenied } from '../modules/access-control/portal-policy';
import { Role } from '@prisma/client';
import { signInRefusal } from '../modules/providers/provider-status';
import { normalizePermissions, type Permissions } from '../modules/access-control/modules';

interface SocketJwtPayload {
  userId: string;
  phone: string | null;
  role: Role;
  portalHost?: string;
  adminSession?: string;
}

export interface AuthenticatedSocketUser {
  id: string;
  phone: string | null;
  role: Role;
  /** TEAM_MEMBER only: what their admin-panel role grants (see access-control). */
  access?: { permissions: Permissions };
}

/**
 * Socket.io middleware that authenticates connections via JWT.
 * 
 * Client must pass token during connection:
 *   io('ws://host', { auth: { token: 'Bearer <jwt>' } })
 */
export async function socketAuthMiddleware(
  socket: Socket,
  next: (err?: Error) => void
): Promise<void> {
  try {
    const rawToken = (socket.handshake.auth?.token as string | undefined) 
      || (socket.handshake.headers?.authorization as string | undefined);

    if (!rawToken) {
      logger.warn(`Socket auth failed: No token provided [${socket.id}]`);
      return next(new Error('Authentication required. Provide a valid JWT in auth.token.'));
    }

    // Support both "Bearer <token>" and raw "<token>" formats
    const token = rawToken.startsWith('Bearer ') ? rawToken.slice(7) : rawToken;

    // Verify JWT
    const decoded = jwt.verify(token, config.JWT_SECRET) as SocketJwtPayload;

    // Validate user still exists and is active
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, phone: true, role: true, status: true, passwordHash: true, accessRole: { select: { permissions: true, loginDomains: true } } },
    });

    if (!user) {
      logger.warn(`Socket auth failed: User ${decoded.userId} not found [${socket.id}]`);
      return next(new Error('User account not found.'));
    }

    if (!isAdminSessionCurrent(user, decoded.adminSession)) {
      return next(new Error('Your password changed. Please sign in again.'));
    }

    // Mirror the REST `authenticate` middleware, which admits ACTIVE and
    // PENDING. Partners sit at PENDING until an admin approves them, and
    // rejecting them here meant their REST calls worked while the chat socket
    // silently refused to connect.
    if (user.status !== 'ACTIVE' && user.status !== 'PENDING') {
      const refusal = await signInRefusal(user);
      if (refusal) {
        logger.warn(`Socket auth failed: User ${user.id} is ${user.status.toLowerCase()} [${socket.id}]`);
        return next(new Error(refusal));
      }
    }

    if (user.role === Role.TEAM_MEMBER) {
      if (!decoded.portalHost) throw portalDenied();
      assertTeamPortal(user.accessRole, socket.handshake.headers, decoded.portalHost);
    }

    // Attach authenticated user to socket data
    socket.data.user = {
      id: user.id,
      phone: user.phone,
      role: user.role,
      ...(user.role === Role.TEAM_MEMBER && { access: { permissions: normalizePermissions(user.accessRole?.permissions) } }),
    } as AuthenticatedSocketUser;

    if (user.role === Role.TEAM_MEMBER) {
      socket.use(async (_packet, done) => {
        try {
          const current = await prisma.user.findUnique({ where: { id: user.id }, select: {
            role: true, status: true, accessRole: { select: { permissions: true, loginDomains: true } },
          } });
          if (!current || current.status !== 'ACTIVE' || current.role !== Role.TEAM_MEMBER) throw portalDenied();
          assertTeamPortal(current.accessRole, socket.handshake.headers, decoded.portalHost);
          socket.data.user.access = { permissions: normalizePermissions(current.accessRole?.permissions) };
          done();
        } catch { done(portalDenied()); socket.disconnect(true); }
      });
    }

    if (user.role === Role.ADMIN) {
      socket.use(async (_packet, done) => {
        try {
          const current = await prisma.user.findUnique({ where: { id: user.id }, select: {
            id: true, role: true, status: true, passwordHash: true,
          } });
          if (!current || current.role !== Role.ADMIN || current.status !== 'ACTIVE' ||
              !isAdminSessionCurrent(current, decoded.adminSession)) throw new Error('Please sign in again.');
          done();
        } catch { done(new Error('Session expired. Please sign in again.')); socket.disconnect(true); }
      });
    }

    logger.debug(`Socket authenticated: ${user.id} (${user.role}) [${socket.id}]`);
    next();
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) {
      logger.warn(`Socket auth failed: Invalid JWT [${socket.id}]`);
      return next(new Error('Invalid or expired token.'));
    }
    logger.error(`Socket auth error: ${(error as Error).message} [${socket.id}]`);
    return next(new Error('Authentication failed.'));
  }
}
