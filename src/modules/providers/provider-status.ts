import { Prisma, UserStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { ForbiddenError, NotFoundError } from '../../utils/errors';
import { assertProviderProfileComplete, assertVendorProfileComplete } from './provider-profile-policy';
import { recoverApprovedDoctorRegistration } from './doctor-registration-recovery';

/**
 * Whether a provider may sign in and take new work.
 *
 * Kept free of heavy imports on purpose: dispatch, sign-in and booking code all
 * read these rules, and the admin actions that change them live in
 * provider-availability.ts.
 */

/**
 * The filter that keeps a provider out of patient lists and dispatch unless
 * they can take new work. Merge into any StaffProfile `where`.
 */
export const takingNewWork: Prisma.StaffProfileWhereInput = {
  isPublished: true,
  verificationStatus: 'APPROVED',
  user: { status: { in: [UserStatus.ACTIVE, UserStatus.PENDING] } },
};

/** Patient requests check availability without applying provider registration rules. */
export async function assertProviderAvailableForBookingRequest(where: { staffProfileId?: string; userId?: string }): Promise<void> {
  await getAvailableProvider(where);
}

/** Provider acceptance requires a complete profile as well as availability. */
export async function assertTakingNewWork(where: { staffProfileId?: string; userId?: string }): Promise<void> {
  const staff = await getAvailableProvider(where);
  assertProviderProfileComplete(staff);
}

async function getAvailableProvider(where: { staffProfileId?: string; userId?: string }) {
  const staff = await prisma.staffProfile.findFirst({
    where: where.staffProfileId ? { id: where.staffProfileId } : { userId: where.userId },
    select: {
      id: true,
      isPublished: true,
      unpublishedReason: true,
      suspensionReason: true,
      suspendedUntil: true,
      staffType: true,
      verificationStatus: true,
      addressText: true,
      gender: true,
      dob: true,
      registrationData: true,
      documents: { select: { documentType: true, fileUrl: true } },
      educations: { select: { degreeName: true, universityName: true, yearOfCompletion: true, type: true } },
      doctorProfile: { select: { specialityId: true, medicalCouncilRegNo: true, clinicName: true } },
      user: { select: { name: true, phone: true, status: true } },
    },
  });
  if (!staff) throw new NotFoundError('Provider not found');
  if (await recoverApprovedDoctorRegistration(staff)) return getAvailableProvider(where);

  const status = staff.user.status;
  if (status === UserStatus.SUSPENDED) {
    throw new ForbiddenError(suspendedMessage(staff.suspensionReason, staff.suspendedUntil));
  }
  if (status === UserStatus.INACTIVE) {
    throw new ForbiddenError('This provider account is deactivated and cannot take bookings.');
  }
  if (!staff.isPublished) {
    throw new ForbiddenError(
      `This provider is not taking new bookings right now${staff.unpublishedReason ? `: ${staff.unpublishedReason}` : '.'}`,
    );
  }
  return staff;
}

export async function assertVendorTakingNewWork(userId: string): Promise<void> {
  const vendor = await prisma.vendorProfile.findUnique({
    where: { userId },
    include: { user: { select: { name: true, phone: true, status: true } } },
  });
  if (!vendor) throw new NotFoundError('Provider not found');
  assertVendorProfileComplete(vendor);
}

export function suspendedMessage(reason: string | null, until: Date | null): string {
  const untilText = until
    ? ` until ${until.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })}`
    : '';
  const because = reason ? ` Reason: ${reason}${/[.!?]$/.test(reason) ? '' : '.'}` : '';
  return `Your account is suspended${untilText}.${because} Please contact support.`;
}

/**
 * Lifts a suspension whose end date has passed. Called wherever a suspended
 * account tries to get in, so no background job is needed for it to end on time.
 * Returns true when the account is active again.
 */
export async function liftExpiredSuspension(userId: string): Promise<boolean> {
  const staff = await prisma.staffProfile.findUnique({
    where: { userId },
    select: { id: true, suspendedUntil: true, user: { select: { status: true } } },
  });
  if (!staff || staff.user.status !== UserStatus.SUSPENDED) return false;
  if (!staff.suspendedUntil || staff.suspendedUntil.getTime() > Date.now()) return false;

  const lifted = await prisma.user.updateMany({
    where: { id: userId, status: UserStatus.SUSPENDED },
    data: { status: UserStatus.ACTIVE },
  });
  if (lifted.count === 0) return false;

  await prisma.$transaction([
    prisma.staffProfile.update({
      where: { id: staff.id },
      data: { suspensionReason: null, suspendedUntil: null },
    }),
    prisma.providerStatusEvent.create({
      data: { staffProfileId: staff.id, action: 'SUSPENSION_LIFTED', reason: 'Suspension period ended' },
    }),
  ]);
  logger.info(`Suspension for provider ${staff.id} ended on schedule.`);
  return true;
}

/** The message a signed-out provider sees, or null when they may sign in. */
export async function signInRefusal(user: { id: string; status: UserStatus | string }): Promise<string | null> {
  if (user.status === UserStatus.SUSPENDED) {
    if (await liftExpiredSuspension(user.id)) return null;
    const staff = await prisma.staffProfile.findUnique({
      where: { userId: user.id },
      select: { suspensionReason: true, suspendedUntil: true },
    });
    return suspendedMessage(staff?.suspensionReason ?? null, staff?.suspendedUntil ?? null);
  }
  if (user.status === UserStatus.INACTIVE) return 'Your account is inactive. Please contact support.';
  return null;
}

