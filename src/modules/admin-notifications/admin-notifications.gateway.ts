import { Server as SocketServer, Socket } from 'socket.io';
import { Role } from '@prisma/client';
import { adminNotifyRoom, adminUserRoom } from './admin-notifications.service';
import { canWatch, type Permissions } from '../access-control/modules';

/**
 * Live delivery of admin notifications.
 *
 * Joining is decided here from the authenticated role, never requested by the
 * client: a browser that could ask to join a room would be a browser that could
 * read another role's notifications. `socketAuthMiddleware` has already put the
 * verified user on `socket.data` before this runs.
 */
export function initializeAdminNotificationGateway(io: SocketServer): void {
  io.on('connection', (socket: Socket) => {
    const user = (socket.data as { user?: { id: string; role: Role; access?: { permissions: Permissions } } })?.user;
    if (!user?.id) return;

    // A team member whose role includes Notifications gets the admin feed.
    const teamFeed = user.role === Role.TEAM_MEMBER && canWatch(user, 'notifications');
    if (user.role === Role.ADMIN || user.role === Role.SUPPORT_AGENT || teamFeed) {
      socket.join(adminNotifyRoom(teamFeed ? Role.ADMIN : user.role));
      // Each device joins its own user's room too, so read state stays in step
      // across every device the admin is signed in on.
      socket.join(adminUserRoom(user.id));
    }
  });
}
