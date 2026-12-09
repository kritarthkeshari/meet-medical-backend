import { isAdminSessionCurrent } from '../utils/admin-session';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import config from '../config';
import prisma from '../utils/prisma';
import { UnauthorizedError, ForbiddenError } from '../utils/errors';
import { assertTeamPortal, portalDenied } from '../modules/access-control/portal-policy';
import { Role } from '@prisma/client';
import { signInRefusal } from '../modules/providers/provider-status';
import { decide, deleteCount, normalizeDeleteGrant, normalizePermissions } from '../modules/access-control/modules';
import { reserveDeletes } from '../modules/access-control/delete-quota';
import { recordAdminRequest, touchLastActive } from '../modules/access-control/activity.service';

interface JwtPayload {
  userId: string;
  phone: string | null;
  role: Role;
  portalHost?: string;
  adminSession?: string;
}

const authentication = (allowRestrictedAccount = false) => async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    let token: string | undefined;

    if (
      req.headers.authorization &&
      req.headers.authorization.startsWith('Bearer')
    ) {
      token = req.headers.authorization.split(' ')[1];
    }

    if (!token) {
      return next(new UnauthorizedError('You are not logged in. Please log in to get access.'));
    }

    // Verify token
    const decoded = jwt.verify(token, config.JWT_SECRET) as JwtPayload;
    // Tokens for other portals (franchise) carry no user.
    if (!decoded?.userId) return next(new UnauthorizedError('Invalid token. Please log in again.'));

    // Check if user still exists
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true, phone: true, role: true, status: true, passwordHash: true, staffProfile: { select: { id: true } },
        accessRole: { select: { id: true, name: true, permissions: true, loginDomains: true, canDelete: true, dailyDeleteLimit: true } },
      },
    });

    if (!user) {
      return next(new UnauthorizedError('The user belonging to this token no longer exists.'));
    }

    if (!isAdminSessionCurrent(user, decoded.adminSession)) {
      return next(new UnauthorizedError('Your password changed. Please sign in again.'));
    }

    if (!allowRestrictedAccount && user.status !== 'ACTIVE' && user.status !== 'PENDING') {
      const refusal = await signInRefusal(user);
      if (refusal) return next(new ForbiddenError(refusal));
    }

    if (user.role === Role.TEAM_MEMBER) {
      if (!decoded.portalHost) return next(portalDenied());
      assertTeamPortal(user.accessRole, req.headers, decoded.portalHost);
    }

    // Grant access
    req.user = {
      id: user.id,
      phone: user.phone,
      role: user.role,
      accountRole: user.role,
      ...(user.staffProfile && { staffId: user.staffProfile.id }),
      ...(user.role === Role.TEAM_MEMBER && { access: teamAccess(user.accessRole) }),
    };
    // "Last active" for admin-panel users (throttled; never blocks).
    touchLastActive(user.id, user.role);

    next();
  } catch (error) {
    if (error instanceof ForbiddenError) return next(error);
    console.error('Auth middleware error:', error);
    if (error instanceof jwt.JsonWebTokenError) {
      return next(new UnauthorizedError('Invalid token. Please log in again.'));
    }
    // Database outages are server failures, not expired credentials.
    return next(error);
  }
};

function teamAccess(role: { id: string; name: string; permissions: unknown; canDelete?: boolean; dailyDeleteLimit?: number | null } | null) {
  return {
    roleId: role?.id ?? null,
    roleName: role?.name ?? null,
    permissions: normalizePermissions(role?.permissions),
    delete: normalizeDeleteGrant(role),
  };
}

export const authenticate = authentication();
// Privacy controls remain available to an authenticated account with restricted service access.
export const authenticateAccountOwner = authentication(true);

/**
 * Attaches `req.user` when a valid Bearer token is present, but never rejects
 * the request. Use for endpoints that are public yet can personalise behaviour
 * for signed-in users (e.g. coupon validation enforcing a per-user limit).
 */
export const optionalAuth = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer')) return next();

    const token = header.split(' ')[1];
    if (!token) return next();

    const decoded = jwt.verify(token, config.JWT_SECRET) as JwtPayload;
    if (!decoded?.userId) return next();
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, phone: true, role: true, status: true, passwordHash: true, staffProfile: { select: { id: true } } },
    });

    if (user && !isAdminSessionCurrent(user, decoded.adminSession)) return next();
    if (user?.role === Role.TEAM_MEMBER) return next();
    if (user && (user.status === 'ACTIVE' || user.status === 'PENDING')) {
      req.user = {
        id: user.id,
        phone: user.phone,
        role: user.role,
        ...(user.staffProfile && { staffId: user.staffProfile.id }),
      };
    }
  } catch {
    // Ignore invalid/expired tokens — the route is public.
  }
  next();
};

/**
 * Middleware to restrict access to specific roles.
 * Must be used after authenticate middleware.
 */
export const restrictTo = (...roles: Role[]) => {
  const guard = (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      return next(new UnauthorizedError('User authentication context not found.'));
    }

    // An admin-panel team member may use an ADMIN route only as far as their
    // role allows (see access-control/modules.ts). Once allowed, the request
    // carries on as ADMIN so the admin code paths behave as they always have;
    // accountRole keeps the real role for anything that needs it.
    if (req.user.role === Role.TEAM_MEMBER && req.user.access && roles.includes(Role.ADMIN)) {
      const user = req.user;
      const access = user.access!;
      const decision = decide({ method: req.method, path: req.originalUrl, body: req.body }, access.permissions, access.delete);
      const refuse = (error: Error & { code?: string }) => {
        recordAdminRequest(req, res, 'DENIED');
        next(error);
      };
      if (!decision.allowed) {
        const error = new ForbiddenError(decision.message) as ForbiddenError & { code?: string };
        error.code = decision.reason === 'DELETE' ? 'ADMIN_DELETE_ONLY' : 'ROLE_ACCESS_DENIED';
        return refuse(error);
      }
      const allow = () => {
        user.role = Role.ADMIN;
        recordAdminRequest(req, res, 'ALLOWED');
        next();
      };
      if (decision.level !== 'DELETE') return allow();
      // A granted delete still counts against the role's daily cap. The
      // reservation is given back if the delete does not succeed.
      reserveDeletes(user.id, access.delete!, deleteCount(req))
        .then((release) => {
          res.on('finish', () => {
            if (res.statusCode >= 400) release().catch(() => undefined);
          });
          allow();
        })
        .catch(refuse);
      return;
    }

    if (!roles.includes(req.user.role)) {
      return next(new ForbiddenError('You do not have permission to perform this action.'));
    }

    // Changes made by a super admin go in the admin activity log too.
    if (req.user.role === Role.ADMIN && roles.includes(Role.ADMIN)) recordAdminRequest(req, res, 'ALLOWED');

    next();
  };
  // Lets tooling (tests/admin-access-coverage) find every admin-reachable route.
  return Object.assign(guard, { allowedRoles: roles });
};
