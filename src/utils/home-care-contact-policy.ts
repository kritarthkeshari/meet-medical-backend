import prisma from './prisma';
import { ForbiddenError } from './errors';

export const HOME_CARE_CONTACT_STATUSES = ['ACCEPTED', 'NURSE_ASSIGNED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'];
export function homeCareContactAllowed(status: string | null | undefined, assigned: unknown): boolean {
  return !!assigned && HOME_CARE_CONTACT_STATUSES.includes(String(status ?? '').trim().toUpperCase());
}

/** The booking id is authoritative: selected/assigned providers have not necessarily accepted. */
/**
 * A care-plan call: the room id is the care-team assignment, valid while the
 * provider is on the team of an active (or paused) subscription.
 */
async function resolveCarePlanCall(assignmentId: string) {
  const a = await prisma.subscriptionProviderAssignment.findFirst({
    where: { id: assignmentId, isActive: true, subscription: { status: { in: ['ACTIVE', 'PAUSED'] } } },
    include: {
      staff: { include: { user: true } },
      subscription: { include: { patient: { include: { user: true } } } },
    },
  });
  if (!a) return null;
  return {
    bookingId: assignmentId,
    patientUserId: a.subscription.patient.userId,
    patientName: a.subscription.patient.user.name,
    staffUserId: a.staff.userId,
    staffName: a.staff.user.name,
    staffType: a.staff.staffType,
    scheduledAt: new Date().toISOString(),
    /** Lets the apps answer without looking up a booking: there is none. */
    kind: 'CARE_PLAN' as const,
  };
}

export async function resolveHomeCareCall(bookingId: string, userId: string) {
  const care = await resolveCarePlanCall(bookingId);
  if (care) {
    if (![care.patientUserId, care.staffUserId].includes(userId)) throw new ForbiddenError('This call is not available to your account.');
    return care;
  }
  const include = { patient: { include: { user: true } }, nurse: { include: { user: true } } };
  const nursing = await prisma.nursingRequest.findUnique({ where: { id: bookingId }, include });
  const service = nursing ? null : await prisma.serviceBooking.findUnique({ where: { id: bookingId },
    include: { patient: { include: { user: true } }, staff: { include: { user: true } } } });
  const booking = nursing ?? service;
  const staff = nursing?.nurse ?? service?.staff;
  if (!booking || !staff || !homeCareContactAllowed(booking.status, staff.id) ||
      ![booking.patient.userId, staff.userId].includes(userId)) {
    throw new ForbiddenError('Patient contact is available only after accepting an active booking.');
  }
  return { bookingId, patientUserId: booking.patient.userId, patientName: booking.patient.user.name,
    staffUserId: staff.userId, staffName: staff.user.name, staffType: staff.staffType,
    scheduledAt: booking.scheduledAt.toISOString() };
}

/** Old pair-based rooms cannot bypass acceptance by opening their room id directly. */
export async function hasAcceptedHomeCareRelationship(patientId: string, staffId: string): Promise<boolean> {
  // Only an accepted, still-active booking permits new patient contact.
  const statuses = HOME_CARE_CONTACT_STATUSES;
  const service = await prisma.serviceBooking.findFirst({where:{patientId,staffId,status:{in:statuses.filter(s=>s!=='NURSE_ASSIGNED') as any}},select:{id:true}});
  if (service) return true;
  return !!await prisma.nursingRequest.findFirst({where:{patientId,nurseId:staffId,status:{in:statuses as any}},select:{id:true}});
}

/** Call teardown still needs the other party after cancellation, without reopening access. */
export async function homeCareCallParties(bookingId: string) {
  const care = await prisma.subscriptionProviderAssignment.findUnique({
    where: { id: bookingId },
    select: { staff: { select: { userId: true } }, subscription: { select: { patient: { select: { userId: true } } } } },
  });
  if (care) return { patientUserId: care.subscription.patient.userId, staffUserId: care.staff.userId };
  const nursing=await prisma.nursingRequest.findUnique({where:{id:bookingId},select:{patient:{select:{userId:true}},nurse:{select:{userId:true}}}});
  if(nursing)return {patientUserId:nursing.patient.userId,staffUserId:nursing.nurse?.userId??''};
  const service=await prisma.serviceBooking.findUnique({where:{id:bookingId},select:{patient:{select:{userId:true}},staff:{select:{userId:true}}}});
  return {patientUserId:service?.patient.userId??'',staffUserId:service?.staff?.userId??''};
}

export const CHAT_LOCKED_REASON = 'Chat is locked because there is no active booking with this patient.';

/** A closed booking cannot borrow permission from a different active booking. */
export async function assertProviderBookingContact(bookingId: string, patientId: string, staffId: string): Promise<void> {
  const statuses = ['ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] as const;
  const [doctor, service, nursing] = await Promise.all([
    prisma.doctorBooking.findFirst({where:{id:bookingId,patientId,doctor:{staffProfileId:staffId},status:{in:[...statuses]}},select:{id:true}}),
    prisma.serviceBooking.findFirst({where:{id:bookingId,patientId,staffId,status:{in:[...statuses]}},select:{id:true}}),
    prisma.nursingRequest.findFirst({where:{id:bookingId,patientId,nurseId:staffId,status:{in:[...statuses,'NURSE_ASSIGNED']}},select:{id:true}}),
  ]);
  if (!doctor && !service && !nursing) throw new ForbiddenError(CHAT_LOCKED_REASON);
}

/** Rooms are pair-based: a second active booking keeps the same thread usable. */
export async function hasActiveProviderChatRelationship(patientId: string, staffId: string): Promise<boolean> {
  if (await hasAcceptedHomeCareRelationship(patientId, staffId)) return true;
  // A provider on the care team of an active care plan can always be reached.
  if (await prisma.subscriptionProviderAssignment.findFirst({
    where: { staffId, isActive: true, subscription: { patientId, status: { in: ['ACTIVE', 'PAUSED'] } } },
    select: { id: true },
  })) return true;
  return !!await prisma.doctorBooking.findFirst({
    where: {patientId, doctor:{staffProfileId:staffId}, status:{in:['ACCEPTED','ON_THE_WAY','ARRIVED','IN_PROGRESS']}},
    select:{id:true},
  });
}

/** Inbox access is batched so it does not issue three queries for every row. */
export async function activeChatPatientIds(staffId: string, patientIds: string[]): Promise<Set<string>> {
  if (!patientIds.length) return new Set();
  const statuses = ['ACCEPTED','ON_THE_WAY','ARRIVED','IN_PROGRESS'] as const;
  const [doctor, service, nursing] = await Promise.all([
    prisma.doctorBooking.findMany({where:{patientId:{in:patientIds},doctor:{staffProfileId:staffId},status:{in:[...statuses]}},select:{patientId:true}}),
    prisma.serviceBooking.findMany({where:{patientId:{in:patientIds},staffId,status:{in:[...statuses]}},select:{patientId:true}}),
    prisma.nursingRequest.findMany({where:{patientId:{in:patientIds},nurseId:staffId,status:{in:[...statuses,'NURSE_ASSIGNED']}},select:{patientId:true}}),
  ]);
  const care = await prisma.subscriptionProviderAssignment.findMany({
    where: { staffId, isActive: true, subscription: { patientId: { in: patientIds }, status: { in: ['ACTIVE', 'PAUSED'] } } },
    select: { subscription: { select: { patientId: true } } },
  });
  return new Set([...doctor,...service,...nursing].map(row=>row.patientId).concat(care.map((c) => c.subscription.patientId)));
}
