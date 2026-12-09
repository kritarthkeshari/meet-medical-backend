import prisma from '../../utils/prisma';
import { Role, SupportSeniority, UserStatus } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { TicketAssignmentService } from './ticket-assignment.service';

/**
 * Support-agent accounts.
 *
 * An agent is an ordinary `User` with `role = SUPPORT_AGENT` plus a
 * `SupportAgentProfile` holding the desk-specific settings. Splitting it that
 * way means agents sign in, get push notifications and appear in audit trails
 * through exactly the same machinery as everyone else — the profile only adds
 * what routing needs to know.
 */
export class SupportAgentService {
  static async list(options: { includeInactive?: boolean } = {}) {
    const profiles = await prisma.supportAgentProfile.findMany({
      where: options.includeInactive ? undefined : { user: { status: UserStatus.ACTIVE } },
      include: {
        user: { select: { id: true, name: true, email: true, phone: true, status: true, lastActiveAt: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const loads = await TicketAssignmentService.listAgents();
    const loadByUser = new Map(loads.map((l) => [l.userId, l.openCount]));

    // Resolve the category names once so the list renders without N lookups.
    const allCategoryIds = [...new Set(profiles.flatMap((p) => p.categoryIds))];
    const categories = allCategoryIds.length
      ? await prisma.ticketCategoryConfig.findMany({
          where: { id: { in: allCategoryIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(categories.map((c) => [c.id, c.name]));

    return profiles.map((p) => ({
      ...p,
      openTickets: loadByUser.get(p.userId) ?? 0,
      categories: p.categoryIds.map((id) => ({ id, name: nameById.get(id) ?? 'Unknown' })),
    }));
  }

  static async getByUserId(userId: string) {
    const profile = await prisma.supportAgentProfile.findUnique({
      where: { userId },
      include: { user: { select: { id: true, name: true, email: true, phone: true, status: true } } },
    });
    if (!profile) throw new NotFoundError('Support agent not found');
    return profile;
  }

  /**
   * Creates an agent, or promotes an existing account into one.
   *
   * Reusing an existing user by phone is deliberate: support staff are often
   * already in the system as a patient or an admin, and forcing a second
   * account would split their notification tokens and their audit history.
   */
  static async create(data: {
    name: string;
    phone: string;
    email?: string;
    password?: string;
    seniority?: SupportSeniority;
    shiftStart?: string;
    shiftEnd?: string;
    maxOpenTickets?: number;
    categoryIds?: string[];
  }) {
    const existing = await prisma.user.findUnique({
      where: { phone: data.phone },
      include: { supportAgentProfile: true },
    });

    if (existing?.supportAgentProfile) {
      throw new BadRequestError('That phone number already belongs to a support agent.');
    }

    // Only a patient account may be promoted. Promoting rewrites the role, email
    // and password, so reusing an admin's or provider's phone here would silently
    // demote that account and lock its owner out (this is how the admin lost
    // access: an agent was created with the admin's phone number).
    if (existing && existing.role !== Role.PATIENT) {
      throw new BadRequestError(
        `That phone number already belongs to a ${existing.role.toLowerCase().replace(/_/g, ' ')} account and cannot be converted into a support agent.`
      );
    }

    const passwordHash = data.password ? await bcrypt.hash(data.password, 10) : undefined;

    const user = existing
      ? await prisma.user.update({
          where: { id: existing.id },
          data: {
            role: Role.SUPPORT_AGENT,
            status: UserStatus.ACTIVE,
            ...(data.email && { email: data.email }),
            ...(passwordHash && { passwordHash }),
          },
        })
      : await prisma.user.create({
          data: {
            name: data.name,
            phone: data.phone,
            email: data.email,
            passwordHash,
            role: Role.SUPPORT_AGENT,
            status: UserStatus.ACTIVE,
          },
        });

    return prisma.supportAgentProfile.create({
      data: {
        userId: user.id,
        seniority: data.seniority ?? SupportSeniority.AGENT,
        shiftStart: data.shiftStart ?? '09:00',
        shiftEnd: data.shiftEnd ?? '18:00',
        maxOpenTickets: data.maxOpenTickets ?? 25,
        categoryIds: data.categoryIds ?? [],
      },
      include: { user: { select: { id: true, name: true, email: true, phone: true, status: true } } },
    });
  }

  static async update(
    userId: string,
    data: Partial<{
      seniority: SupportSeniority;
      shiftStart: string;
      shiftEnd: string;
      acceptingNew: boolean;
      maxOpenTickets: number;
      categoryIds: string[];
      name: string;
      email: string;
      status: UserStatus;
    }>
  ) {
    await this.getByUserId(userId);

    const { name, email, status, ...profileData } = data;
    if (name || email || status) {
      await prisma.user.update({
        where: { id: userId },
        data: { ...(name && { name }), ...(email && { email }), ...(status && { status }) },
      });
    }

    return prisma.supportAgentProfile.update({
      where: { userId },
      data: profileData,
      include: { user: { select: { id: true, name: true, email: true, phone: true, status: true } } },
    });
  }

  /** The agent's own online/offline toggle in the dashboard header. */
  static async setPresence(userId: string, isOnline: boolean) {
    await this.getByUserId(userId);
    return prisma.supportAgentProfile.update({
      where: { userId },
      data: { isOnline },
      select: { userId: true, isOnline: true, acceptingNew: true },
    });
  }

  /**
   * Removes the desk profile and demotes the account back to a patient.
   *
   * The user row survives on purpose — deleting it would cascade away every
   * ticket they ever handled, along with the audit trail on those tickets.
   * Their open tickets go back to the unassigned queue.
   */
  static async remove(userId: string) {
    await this.getByUserId(userId);

    await prisma.supportTicket.updateMany({
      where: { assignedToUserId: userId, status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_FOR_USER'] } },
      data: { assignedToUserId: null, assignedAt: null },
    });

    await prisma.supportAgentProfile.delete({ where: { userId } });
    await prisma.user.update({ where: { id: userId }, data: { role: Role.PATIENT } });

    return { userId, removed: true };
  }
}

/**
 * Customer lookup for the back-office "raise a ticket on their behalf" form.
 *
 * Deliberately narrow: it needs at least two characters, returns at most ten
 * rows, and selects only what the picker renders. An agent needs to find one
 * person by name or phone, not to enumerate the user table.
 */
export async function searchCustomers(query: string) {
  const q = query.trim();
  if (q.length < 2) return [];

  return prisma.user.findMany({
    where: {
      status: { not: UserStatus.INACTIVE },
      OR: [
        { name: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q } },
        { email: { contains: q, mode: 'insensitive' } },
      ],
    },
    select: { id: true, name: true, phone: true, email: true, role: true },
    orderBy: { name: 'asc' },
    take: 10,
  });
}

export default SupportAgentService;
