import { Prisma, StaffType } from '@prisma/client';
import prisma from '../../utils/prisma';
import { takingNewWork } from './provider-status';

/** The provider categories a patient can be cared for by directly. */
export const TEAM_CATEGORIES: StaffType[] = [
  StaffType.DOCTOR,
  StaffType.NURSE,
  StaffType.PHYSIOTHERAPIST,
  StaffType.CARETAKER,
];

export interface TeamProvider {
  id: string;
  name: string;
  category: StaffType;
  /** The doctor's speciality. Other categories have no equivalent, so null. */
  speciality: string | null;
  rating: number;
  isOnline: boolean;
  photoUrl: string | null;
  /** The photo an admin uploaded for this showcase; null until they do. */
  teamPhotoUrl: string | null;
  gender: string | null;
  /** Added by an admin by hand: there is no provider profile or booking page behind it. */
  isManual: boolean;
}

interface TeamCandidate {
  id: string;
  staffType: StaffType;
}

/**
 * Who appears, category by category: only the people an admin picked or added,
 * in their order. A category nobody has been chosen for stays empty: filling it
 * with approved providers would put seed and test accounts on the public site.
 */
export function chooseTeam(curated: TeamCandidate[]): string[] {
  return TEAM_CATEGORIES.flatMap((category) =>
    curated.filter((member) => member.staffType === category).map((member) => member.id),
  );
}

/** The admin's choices, or none while the care_team_members table isn't deployed yet. */
async function loadCuratedMembers() {
  try {
    return await prisma.careTeamMember.findMany({
      where: {
        isVisible: true,
        OR: [
          { staffProfile: { is: { ...takingNewWork, staffType: { in: TEAM_CATEGORIES } } } },
          { staffProfileId: null, category: { in: TEAM_CATEGORIES }, name: { not: null } },
        ],
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        staffProfileId: true,
        photoUrl: true,
        name: true,
        category: true,
        speciality: true,
        staffProfile: { select: { staffType: true } },
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2021') return [];
    throw error;
  }
}

export class ProviderTeamService {
  /**
   * The "Our Care Team" showcase on the patient app and website. This route is
   * public, so it selects fields one by one and must only ever gain fields that
   * are safe to show to anyone.
   */
  static async getTeam(): Promise<{ providers: TeamProvider[] }> {
    const members = await loadCuratedMembers();

    // A member added by hand is known by its own id; a provider by theirs.
    const curated = members.map((member) => ({
      id: member.staffProfileId ?? member.id,
      staffType: (member.staffProfile?.staffType ?? member.category) as StaffType,
    }));
    const picked = chooseTeam(curated);
    if (picked.length === 0) return { providers: [] };

    const manual = new Map(
      members.filter((member) => !member.staffProfileId).map((member) => [member.id, member]),
    );
    const pickedProviders = picked.filter((id) => !manual.has(id));

    const rows = pickedProviders.length === 0 ? [] : await prisma.staffProfile.findMany({
      where: { id: { in: pickedProviders } },
      select: {
        id: true,
        staffType: true,
        rating: true,
        isOnline: true,
        profilePicUrl: true,
        gender: true,
        user: { select: { name: true } },
        doctorProfile: { select: { speciality: { select: { name: true } } } },
      },
    });

    // The team photo is for this showcase only; everywhere else keeps profilePicUrl.
    const teamPhotos = new Map(members.map((member) => [member.staffProfileId, member.photoUrl]));
    const byId = new Map(rows.map((row) => [row.id, row]));

    const providers = picked.flatMap((id): TeamProvider[] => {
      const added = manual.get(id);
      if (added) {
        const name = added.name?.trim();
        if (!name || !added.category) return [];
        return [{
          id: added.id,
          name,
          category: added.category,
          speciality: added.speciality?.trim() || null,
          rating: 0,
          isOnline: false,
          photoUrl: added.photoUrl,
          teamPhotoUrl: added.photoUrl,
          gender: null,
          isManual: true,
        }];
      }

      const row = byId.get(id);
      if (!row || row.user.name.trim().length === 0) return [];
      return [{
        id: row.id,
        name: row.user.name,
        category: row.staffType,
        speciality: row.doctorProfile?.speciality?.name ?? null,
        rating: row.rating,
        isOnline: row.isOnline,
        photoUrl: teamPhotos.get(row.id) || row.profilePicUrl,
        teamPhotoUrl: teamPhotos.get(row.id) ?? null,
        gender: row.gender,
        isManual: false,
      }];
    });

    return { providers };
  }
}
