/**
 * Permanent deletion of a provider (STAFF or VENDOR) account, for the super
 * admin only.
 *
 * Why it exists: providers are normally never deleted (deactivate, suspend or
 * unpublish instead), but test and mistaken registrations hold a mobile number
 * the team needs back, so that the same number can register again in the
 * provider app from a clean registration form.
 *
 * What "safely" means here:
 * - Refused while the provider has work in flight (bookings, nursing requests,
 *   ambulance trips, care-plan visits or active care-plan assignments), money
 *   owed to them (wallet balance) or a pending payout, or medical records they
 *   wrote (EMR records belong to the patient and are never deleted with the
 *   provider). The check lists every blocker so the admin can clear it first.
 * - Past bookings, reviews, reports and wallet transactions are kept for the
 *   patient and for accounting; only their link to this provider is cleared.
 * - Everything that belongs only to the provider (profile, sub-profile,
 *   documents, education, availability, registration draft, devices,
 *   notifications, chat rooms, provider requests…) is removed, all in one
 *   transaction: either the whole account goes, or nothing changes.
 * - The OTP challenges for the number are cleared, so a fresh sign-up with the
 *   same number starts clean.
 */
import { Prisma, Role } from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';

const ACTIVE_BOOKING = ['PENDING', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] as const;
const ACTIVE_NURSING = ['PENDING', 'NURSE_ASSIGNED', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] as const;
const ACTIVE_AMBULANCE = ['REQUESTED', 'DISPATCHED', 'DRIVER_ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'ARRIVED_AT_PICKUP', 'TRANSPORTING', 'ARRIVED_AT_DESTINATION'] as const;
const ACTIVE_VISIT = ['REQUESTED', 'SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] as const;

export interface DeletionBlocker { key: string; label: string; count: number }
export interface DeletionCheck {
  userId: string;
  name: string;
  phone: string | null;
  email: string | null;
  role: Role;
  providerType: string | null;
  canDelete: boolean;
  blockers: DeletionBlocker[];
  /** History that is kept (provider link cleared), shown so the admin knows. */
  history: DeletionBlocker[];
}

type Db = Prisma.TransactionClient | typeof prisma;

async function loadProvider(db: Db, userId: string) {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      id: true, name: true, phone: true, email: true, role: true,
      staffProfile: { select: { id: true, staffType: true, walletBalance: true, doctorProfile: { select: { id: true } } } },
      vendorProfile: { select: { id: true, businessType: true, walletBalance: true } },
      patientProfile: { select: { id: true } },
    },
  });
  if (!user) throw new NotFoundError('Account not found. It may already have been deleted.');
  if (user.role !== Role.STAFF && user.role !== Role.VENDOR) {
    throw new BadRequestError('Only provider (staff or vendor) accounts can be permanently deleted here.');
  }
  return user;
}

async function inspect(db: Db, user: Awaited<ReturnType<typeof loadProvider>>): Promise<DeletionCheck> {
  const staffId = user.staffProfile?.id;
  const doctorId = user.staffProfile?.doctorProfile?.id;
  const vendorId = user.vendorProfile?.id;
  const none = Promise.resolve(0);

  const [
    activeBookings, activeDoctorBookings, activeNursing, activeAmbulance, activeVisits, activeAssignments,
    emrRecords, pendingStaffTx, activeLab, activePharmacy, rentals, pendingVendorTx,
    pastBookings, reviews, transactions,
  ] = await Promise.all([
    staffId ? db.serviceBooking.count({ where: { staffId, status: { in: [...ACTIVE_BOOKING] } } }) : none,
    doctorId ? db.doctorBooking.count({ where: { doctorId, status: { in: [...ACTIVE_BOOKING] } } }) : none,
    staffId ? db.nursingRequest.count({ where: { nurseId: staffId, status: { in: [...ACTIVE_NURSING] } } }) : none,
    staffId ? db.ambulanceBooking.count({ where: { driverId: staffId, status: { in: [...ACTIVE_AMBULANCE] } } }) : none,
    staffId ? db.subscriptionVisit.count({ where: { staffId, status: { in: [...ACTIVE_VISIT] } } }) : none,
    staffId ? db.subscriptionProviderAssignment.count({ where: { staffId, isActive: true } }) : none,
    staffId ? db.eMRRecord.count({ where: { staffId } }) : none,
    staffId ? db.walletTransaction.count({ where: { staffProfileId: staffId, status: 'PENDING' } }) : none,
    vendorId ? db.labTestBooking.count({ where: { vendorId, status: { in: [...ACTIVE_BOOKING] } } }) : none,
    vendorId ? db.pharmacyOrder.count({ where: { vendorId, status: { in: [...ACTIVE_BOOKING] } } }) : none,
    vendorId ? db.equipmentRental.count({ where: { vendorId } }) : none,
    vendorId ? db.walletTransaction.count({ where: { vendorProfileId: vendorId, status: 'PENDING' } }) : none,
    staffId ? db.serviceBooking.count({ where: { staffId, status: { notIn: [...ACTIVE_BOOKING] } } }) : none,
    staffId ? db.review.count({ where: { staffProfileId: staffId } }) : none,
    staffId || vendorId
      ? db.walletTransaction.count({ where: { OR: [...(staffId ? [{ staffProfileId: staffId }] : []), ...(vendorId ? [{ vendorProfileId: vendorId }] : [])] } })
      : none,
  ]);

  const wallet = Number(user.staffProfile?.walletBalance ?? 0) + Number(user.vendorProfile?.walletBalance ?? 0);
  const blockers: DeletionBlocker[] = [
    { key: 'activeBookings', label: 'Active or upcoming bookings', count: activeBookings + activeDoctorBookings },
    { key: 'activeNursing', label: 'Active nursing requests', count: activeNursing },
    { key: 'activeAmbulance', label: 'Active ambulance trips', count: activeAmbulance },
    { key: 'activeVisits', label: 'Upcoming care-plan visits', count: activeVisits },
    { key: 'activeAssignments', label: 'Active care-plan assignments', count: activeAssignments },
    { key: 'emrRecords', label: 'Patient medical (EMR) records written by this provider', count: emrRecords },
    { key: 'pendingPayouts', label: 'Pending wallet transactions / payouts', count: pendingStaffTx + pendingVendorTx },
    { key: 'activeVendorOrders', label: 'Active lab or pharmacy orders', count: activeLab + activePharmacy },
    { key: 'equipmentRentals', label: 'Equipment rentals', count: rentals },
    { key: 'walletBalance', label: `Wallet balance ₹${wallet.toFixed(2)} (settle it first)`, count: Math.abs(wallet) > 0.004 ? 1 : 0 },
    { key: 'patientProfile', label: 'Account also has a patient profile', count: user.patientProfile ? 1 : 0 },
  ].filter((b) => b.count > 0);

  const history: DeletionBlocker[] = [
    { key: 'pastBookings', label: 'Completed / cancelled bookings (kept, unassigned)', count: pastBookings },
    { key: 'reviews', label: 'Reviews (kept, unlinked)', count: reviews },
    { key: 'transactions', label: 'Wallet transactions (kept, unlinked)', count: transactions },
  ].filter((b) => b.count > 0);

  return {
    userId: user.id, name: user.name, phone: user.phone, email: user.email, role: user.role,
    providerType: user.staffProfile?.staffType ?? user.vendorProfile?.businessType ?? null,
    canDelete: blockers.length === 0, blockers, history,
  };
}

export async function checkProviderDeletion(userId: string): Promise<DeletionCheck> {
  return inspect(prisma, await loadProvider(prisma, userId));
}

const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '').slice(-10);

export async function deleteProviderPermanently(userId: string, actorId: string, confirmPhone: string) {
  if (userId === actorId) throw new BadRequestError('You cannot delete your own account.');

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const user = await loadProvider(tx, userId);

    // The admin types the number to confirm, so the wrong row is never removed.
    const expected = digits(user.phone);
    if (expected ? digits(confirmPhone) !== expected : confirmPhone.trim() !== user.id) {
      throw new BadRequestError('The confirmation does not match this account\'s mobile number.');
    }

    const check = await inspect(tx, user);
    if (!check.canDelete) {
      throw new ConflictError(`Cannot delete yet: ${check.blockers.map((b) => `${b.label} (${b.count})`).join('; ')}.`);
    }

    const staffId = user.staffProfile?.id;
    const doctorId = user.staffProfile?.doctorProfile?.id;
    const vendorId = user.vendorProfile?.id;

    if (staffId) {
      // History kept for patients and accounting; only the provider link goes.
      await tx.serviceBooking.updateMany({ where: { staffId }, data: { staffId: null } });
      await tx.nursingRequest.updateMany({ where: { nurseId: staffId }, data: { nurseId: null } });
      await tx.ambulanceBooking.updateMany({ where: { driverId: staffId }, data: { driverId: null } });
      await tx.review.updateMany({ where: { staffProfileId: staffId }, data: { staffProfileId: null } });
      await tx.subscriptionReport.updateMany({ where: { staffId }, data: { staffId: null } });
      await tx.subscriptionVisit.updateMany({ where: { staffId }, data: { staffId: null } });
      await tx.walletTransaction.updateMany({ where: { staffProfileId: staffId }, data: { staffProfileId: null } });
      // Rows that cannot exist without the provider.
      await tx.subscriptionProviderAssignment.deleteMany({ where: { staffId } });
      await tx.providerRequest.deleteMany({ where: { staffProfileId: staffId } });
    }
    if (doctorId) {
      await tx.doctorBooking.updateMany({ where: { doctorId }, data: { doctorId: null } });
    }
    if (vendorId) {
      await tx.labTestBooking.updateMany({ where: { vendorId }, data: { vendorId: null } });
      await tx.pharmacyOrder.updateMany({ where: { vendorId }, data: { vendorId: null } });
      await tx.walletTransaction.updateMany({ where: { vendorProfileId: vendorId }, data: { vendorProfileId: null } });
    }

    // Profiles, sub-profiles, documents, education, availability, chat rooms,
    // devices, notifications, registration draft… cascade from the user row.
    await tx.user.delete({ where: { id: userId } });

    if (user.phone) {
      const ten = digits(user.phone);
      await tx.authOtpChallenge.deleteMany({ where: { OR: [{ phone: user.phone }, ...(ten ? [{ phone: { endsWith: ten } }] : [])] } });
    }

    await tx.adminActivity.create({
      data: {
        userId: actorId, type: 'ACTION', method: 'DELETE', module: 'providers', status: 200,
        path: `/api/v1/admin/provider-accounts/${userId}`,
        summary: `Permanently deleted provider ${user.name} (${check.providerType ?? user.role}, ${user.phone ?? 'no phone'}, id ${userId}).`,
      },
    });

    return { id: user.id, name: user.name, phone: user.phone, providerType: check.providerType };
  }, { timeout: 30_000 });

  return result;
}
