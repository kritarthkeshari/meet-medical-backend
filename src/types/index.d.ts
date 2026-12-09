import { Role } from '@prisma/client';
import type { DeleteGrant, Permissions } from '../modules/access-control/modules';

declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        phone: string | null;
        /**
         * For a TEAM_MEMBER this becomes ADMIN once restrictTo() has checked the
         * request against their role, so admin code paths behave the same.
         * The real role is always in `accountRole`.
         */
        role: Role;
        accountRole?: Role;
        staffId?: string;
        /** Set for TEAM_MEMBER accounts only. */
        access?: { roleId: string | null; roleName: string | null; permissions: Permissions; delete?: DeleteGrant };
      };
    }
  }
}
