import { Prisma, StaffType } from '@prisma/client';
import prisma from '../../utils/prisma';
import { NotFoundError } from '../../utils/errors';
import { liveFixFor, trailFor } from './provider-map.hub';

/**
 * What the admin map shows about each provider.
 *
 * One row shape for the whole map, built by one query path, whether it is the
 * first load, a single provider refetched after a live change, or the side
 * panel — so the list, the markers and the panel can never disagree.
 */

/// A position is "live" while fixes keep arriving; after this it is last-known.
export const LIVE_WINDOW_MS = 2 * 60 * 1000;

const ACTIVE_SERVICE = ['ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] as const;
const ACTIVE_NURSING = ['NURSE_ASSIGNED', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] as const;

const SERVICE_LABEL: Record<string, string> = {
  DOCTOR_VISIT: 'Doctor Visit',
  NURSE_VISIT: 'Nurse Visit',
  INJECTION: 'Injection at Home',
  PHYSIOTHERAPY: 'Physiotherapy',
  CARETAKER: 'Caretaker',
  AMBULANCE: 'Ambulance',
  MEDICAL_EQUIPMENT: 'Medical Equipment',
  MEDICINE_ORDER: 'Medicine Order',
  LAB_TEST: 'Lab Test',
};

const staffSelect = {
  id: true,
  userId: true,
  staffType: true,
  verificationStatus: true,
  rating: true,
  isOnline: true,
  latitude: true,
  longitude: true,
  lastLocationAt: true,
  serviceRadiusKm: true,
  addressText: true,
  profilePicUrl: true,
  // Fallback for providers whose photo was uploaded as a document instead.
  documents: { where: { documentType: 'PROFILE_PHOTO' }, orderBy: { updatedAt: 'desc' }, take: 1, select: { fileUrl: true } },
  user: { select: { name: true, phone: true, status: true } },
} satisfies Prisma.StaffProfileSelect;

type StaffRow = Prisma.StaffProfileGetPayload<{ select: typeof staffSelect }>;

export interface ProviderJob {
  bookingNumber: number | null;
  id: string;
  kind: 'SERVICE' | 'NURSING';
  status: string;
  service: string;
  patientName: string;
  patientPhone: string | null;
  scheduledAt: string;
  destination: { lat: number; lng: number } | null;
  distanceKm: number | null;
}

function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

/// Active jobs for the given providers (by staff profile id), newest first.
async function activeJobs(staffIds?: string[]) {
  const [services, nursing] = await Promise.all([
    prisma.serviceBooking.findMany({
      where: { staffId: staffIds ? { in: staffIds } : { not: null }, status: { in: [...ACTIVE_SERVICE] } },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true, bookingNumber: true,
        staffId: true,
        status: true,
        serviceType: true,
        scheduledAt: true,
        startLocationLat: true,
        startLocationLng: true,
        patient: { select: { user: { select: { name: true, phone: true } } } },
      },
    }),
    prisma.nursingRequest.findMany({
      where: { nurseId: staffIds ? { in: staffIds } : { not: null }, status: { in: [...ACTIVE_NURSING] } },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true, bookingNumber: true,
        nurseId: true,
        status: true,
        scheduledAt: true,
        startLocationLat: true,
        startLocationLng: true,
        nursingService: { select: { name: true } },
        patient: { select: { user: { select: { name: true, phone: true } } } },
      },
    }),
  ]);

  const byStaff = new Map<string, Omit<ProviderJob, 'distanceKm'>>();
  const put = (staffId: string | null, job: Omit<ProviderJob, 'distanceKm'>) => {
    if (staffId && !byStaff.has(staffId)) byStaff.set(staffId, job);
  };
  for (const b of services) {
    put(b.staffId, {
      id: b.id,
      bookingNumber: b.bookingNumber,
      kind: 'SERVICE',
      status: b.status,
      service: SERVICE_LABEL[b.serviceType] ?? b.serviceType,
      patientName: b.patient?.user?.name ?? 'Patient',
      patientPhone: b.patient?.user?.phone ?? null,
      scheduledAt: b.scheduledAt.toISOString(),
      destination: b.startLocationLat && b.startLocationLng ? { lat: b.startLocationLat, lng: b.startLocationLng } : null,
    });
  }
  for (const r of nursing) {
    put(r.nurseId, {
      id: r.id,
      bookingNumber: r.bookingNumber,
      kind: 'NURSING',
      status: r.status,
      service: r.nursingService?.name ?? 'Home care',
      patientName: r.patient?.user?.name ?? 'Patient',
      patientPhone: r.patient?.user?.phone ?? null,
      scheduledAt: r.scheduledAt.toISOString(),
      destination: r.startLocationLat && r.startLocationLng ? { lat: r.startLocationLat, lng: r.startLocationLng } : null,
    });
  }
  return byStaff;
}

function toRow(staff: StaffRow, job: Omit<ProviderJob, 'distanceKm'> | undefined) {
  const live = liveFixFor(staff.userId);
  const location = live
    ? { lat: live.lat, lng: live.lng, heading: live.heading, speed: live.speed, accuracy: live.accuracy, at: new Date(live.at).toISOString() }
    : staff.latitude != null && staff.longitude != null && !(staff.latitude === 0 && staff.longitude === 0)
      ? { lat: staff.latitude, lng: staff.longitude, heading: 0, speed: 0, accuracy: 0, at: staff.lastLocationAt?.toISOString() ?? null }
      : null;

  return {
    userId: staff.userId,
    staffProfileId: staff.id,
    name: staff.user?.name ?? 'Provider',
    phone: staff.user?.phone ?? null,
    accountStatus: staff.user?.status ?? null,
    staffType: staff.staffType,
    verificationStatus: staff.verificationStatus,
    rating: staff.rating,
    isOnline: staff.isOnline,
    serviceRadiusKm: staff.serviceRadiusKm,
    baseAddress: staff.addressText,
    /// A stored S3 key or URL; the admin panel resolves it the way it resolves every upload.
    photo: staff.profilePicUrl?.trim() || staff.documents[0]?.fileUrl?.trim() || null,
    location,
    job: job
      ? { ...job, distanceKm: location && job.destination ? Number(km(location, job.destination).toFixed(2)) : null }
      : null,
  };
}

export type ProviderRow = ReturnType<typeof toRow>;

export interface SnapshotFilters {
  /// active: online or on a job. all: also offline providers with a last-known position.
  scope?: 'active' | 'all';
  types?: StaffType[];
}

export async function snapshot(filters: SnapshotFilters = {}) {
  const jobs = await activeJobs();
  const onJob = [...jobs.keys()];

  const where: Prisma.StaffProfileWhereInput = {
    ...(filters.types?.length ? { staffType: { in: filters.types } } : {}),
    ...(filters.scope === 'all'
      ? { OR: [{ isOnline: true }, { id: { in: onJob } }, { latitude: { not: null } }] }
      : { OR: [{ isOnline: true }, { id: { in: onJob } }] }),
  };

  const staff = await prisma.staffProfile.findMany({ where, select: staffSelect, orderBy: { user: { name: 'asc' } } });
  const rows = staff.map((s) => toRow(s, jobs.get(s.id)));

  return { providers: rows, generatedAt: new Date().toISOString(), liveWindowMs: LIVE_WINDOW_MS };
}

/// The rows for some providers, after a live change told the map they moved on.
export async function rowsFor(userIds: string[]) {
  const staff = await prisma.staffProfile.findMany({ where: { userId: { in: userIds } }, select: staffSelect });
  const jobs = await activeJobs(staff.map((s) => s.id));
  return staff.map((s) => toRow(s, jobs.get(s.id)));
}

export async function summary() {
  const liveSince = Date.now() - LIVE_WINDOW_MS;
  const [online, jobs, recentFixes] = await Promise.all([
    prisma.staffProfile.findMany({ where: { isOnline: true }, select: { userId: true, lastLocationAt: true } }),
    activeJobs(),
    prisma.staffProfile.count({ where: { lastLocationAt: { gte: new Date(liveSince) } } }),
  ]);
  const live = online.filter((s) => {
    const fix = liveFixFor(s.userId);
    return (fix?.at ?? s.lastLocationAt?.getTime() ?? 0) >= liveSince;
  }).length;
  return { online: online.length, live, onJob: jobs.size, reportingRecently: recentFixes };
}

export async function detail(userId: string) {
  const staff = await prisma.staffProfile.findUnique({ where: { userId }, select: staffSelect });
  if (!staff) throw new NotFoundError('Provider not found.');

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const [jobs, completedToday, lastCompleted] = await Promise.all([
    activeJobs([staff.id]),
    prisma.serviceBooking.count({ where: { staffId: staff.id, status: 'COMPLETED', completedAt: { gte: startOfDay } } }),
    prisma.serviceBooking.findFirst({
      where: { staffId: staff.id, status: 'COMPLETED' },
      orderBy: { completedAt: 'desc' },
      select: { id: true, serviceType: true, completedAt: true },
    }),
  ]);

  return {
    ...toRow(staff, jobs.get(staff.id)),
    trail: trailFor(userId),
    completedToday,
    lastCompleted: lastCompleted
      ? {
          id: lastCompleted.id,
          service: SERVICE_LABEL[lastCompleted.serviceType] ?? lastCompleted.serviceType,
          completedAt: lastCompleted.completedAt?.toISOString() ?? null,
        }
      : null,
  };
}
