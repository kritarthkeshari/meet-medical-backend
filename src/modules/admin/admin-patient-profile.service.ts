/**
 * Admin views and edits of one patient: their subscriptions (every status),
 * their name, email and profile picture.
 */
import { Prisma, Role } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';

async function patientOf(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, patientProfile: { select: { id: true } } } });
  if (!user) throw new NotFoundError('Patient not found.');
  if (user.role !== Role.PATIENT || !user.patientProfile) throw new BadRequestError('This account is not a patient.');
  return user.patientProfile.id;
}

/** Every care subscription the patient owns (active, paused, expired, cancelled, unpaid…), newest first. */
export async function listPatientSubscriptions(userId: string) {
  const patientId = await patientOf(userId);
  const [care, legacy] = await Promise.all([
    prisma.patientSubscription.findMany({
      where: { patientId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, subscriptionNumber: true, status: true, billingCycle: true, source: true,
        startDate: true, endDate: true, autoRenew: true, totalAmount: true, paymentStatus: true, paidAt: true,
        cancelledAt: true, cancelReason: true, createdAt: true, maxMembers: true,
        plan: { select: { id: true, name: true, category: true } },
        _count: { select: { members: true } },
      },
    }),
    prisma.subscription.findMany({
      where: { patientId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, planName: true, isActive: true, startDate: true, endDate: true, autoRenew: true, createdAt: true },
    }),
  ]);
  return { care, legacy };
}

export const adminPatientProfileBody = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120).optional(),
  /** Empty string clears the email. */
  email: z.union([z.string().trim().toLowerCase().email('Enter a valid email address.'), z.literal('')]).optional(),
});

/** Admin edit of a patient's name and email (email may be added, changed or cleared). */
export async function updatePatientBasics(userId: string, input: z.infer<typeof adminPatientProfileBody>) {
  await patientOf(userId);
  const data: Prisma.UserUpdateInput = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.email !== undefined) {
    if (input.email === '') data.email = null;
    else {
      const taken = await prisma.user.findFirst({ where: { email: { equals: input.email, mode: 'insensitive' }, NOT: { id: userId } }, select: { id: true } });
      if (taken) throw new ConflictError('This email address is already used by another account.');
      data.email = input.email;
    }
  }
  if (!Object.keys(data).length) throw new BadRequestError('Nothing to update.');
  try {
    return await prisma.user.update({
      where: { id: userId }, data,
      select: { id: true, name: true, email: true, phone: true, patientProfile: { select: { profilePicUrl: true } } },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictError('This email address is already used by another account.');
    throw error;
  }
}
