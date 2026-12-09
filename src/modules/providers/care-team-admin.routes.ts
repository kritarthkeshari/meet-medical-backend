import { NextFunction, Request, Response, Router } from 'express';
import { Prisma, StaffType } from '@prisma/client';
import { z } from 'zod';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import prisma from '../../utils/prisma';
import { NotFoundError } from '../../utils/errors';
import { takingNewWork } from './provider-status';
import { TEAM_CATEGORIES } from './provider-team.service';

/**
 * The admin's "Our Care Team" controls: who appears in each category, in what
 * order, and an optional photo used only in that showcase. Besides providers,
 * an admin can add a member by hand (name, category, photo) who has no provider
 * account. Admin only; mounted at /api/v1/admin/care-team.
 */

const router = Router();
router.use(authenticate, restrictTo('ADMIN'));

const handle =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

const category = z.enum(TEAM_CATEGORIES as [StaffType, ...StaffType[]]);

const listSchema = z.object({
  query: z.object({
    category,
    search: z.string().trim().max(100).optional(),
  }),
});

const updateSchema = z.object({
  params: z.object({ staffProfileId: z.string().uuid('Invalid provider id') }),
  body: z
    .object({
      isVisible: z.boolean().optional(),
      photoUrl: z.string().trim().min(1).max(2048).nullable().optional(),
    })
    .refine((body) => body.isVisible !== undefined || body.photoUrl !== undefined, {
      message: 'Nothing to change',
    }),
});

const orderSchema = z.object({
  body: z
    .object({
      staffProfileIds: z.array(z.string().uuid('Invalid provider id')).min(1).max(200).optional(),
      // Providers and hand-added members in one list, so they can be ordered together.
      members: z
        .array(z.object({ kind: z.enum(['provider', 'manual']), id: z.string().uuid('Invalid member id') }))
        .min(1)
        .max(200)
        .optional(),
    })
    .refine((body) => body.staffProfileIds !== undefined || body.members !== undefined, {
      message: 'Nothing to order',
    }),
});

const memberName = z.string().trim().min(2, 'Name is too short').max(120);
const memberSpeciality = z.string().trim().max(120);
const memberPhoto = z.string().trim().min(1).max(2048);

const createManualSchema = z.object({
  body: z.object({
    category,
    name: memberName,
    speciality: memberSpeciality.nullable().optional(),
    photoUrl: memberPhoto.nullable().optional(),
    isVisible: z.boolean().optional(),
  }),
});

const updateManualSchema = z.object({
  params: z.object({ memberId: z.string().uuid('Invalid member id') }),
  body: z
    .object({
      name: memberName.optional(),
      speciality: memberSpeciality.nullable().optional(),
      photoUrl: memberPhoto.nullable().optional(),
      isVisible: z.boolean().optional(),
    })
    .refine((body) => Object.values(body).some((value) => value !== undefined), {
      message: 'Nothing to change',
    }),
});

const manualIdSchema = z.object({
  params: z.object({ memberId: z.string().uuid('Invalid member id') }),
});

/** Members of one category, provider or hand-added. */
const inCategory = (staffType: StaffType): Prisma.CareTeamMemberWhereInput => ({
  OR: [{ staffProfile: { is: { staffType } } }, { staffProfileId: null, category: staffType }],
});

/** New members go to the end of their category. */
async function nextSortOrder(staffType: StaffType) {
  const last = await prisma.careTeamMember.aggregate({
    where: inCategory(staffType),
    _max: { sortOrder: true },
  });
  return (last._max.sortOrder ?? -1) + 1;
}

const manualSelect = {
  id: true,
  name: true,
  category: true,
  speciality: true,
  photoUrl: true,
  isVisible: true,
  sortOrder: true,
} satisfies Prisma.CareTeamMemberSelect;

router.get(
  '/',
  validate(listSchema),
  handle(async (req, res) => {
    const staffType = req.query.category as StaffType;
    const search = req.query.search as string | undefined;

    const where: Prisma.StaffProfileWhereInput = {
      staffType,
      OR: [takingNewWork, { careTeamMember: { is: { isVisible: true } } }],
      ...(search ? { user: { name: { contains: search, mode: 'insensitive' } } } : {}),
    };

    const [rows, manualRows] = await Promise.all([
      prisma.staffProfile.findMany({
        where,
        take: 200,
        orderBy: { user: { name: 'asc' } },
        select: {
          id: true,
          rating: true,
          isPublished: true,
          verificationStatus: true,
          profilePicUrl: true,
          user: { select: { name: true, status: true } },
          doctorProfile: { select: { speciality: { select: { name: true } } } },
          careTeamMember: { select: { id: true, isVisible: true, photoUrl: true, sortOrder: true } },
        },
      }),
      prisma.careTeamMember.findMany({
        where: {
          staffProfileId: null,
          category: staffType,
          ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
        },
        take: 200,
        select: manualSelect,
      }),
    ]);

    const fromProviders = rows.map((row) => ({
      kind: 'provider' as const,
      memberId: row.careTeamMember?.id ?? null,
      staffProfileId: row.id as string | null,
      name: row.user.name,
      speciality: row.doctorProfile?.speciality?.name ?? null,
      rating: row.rating,
      profilePicUrl: row.profilePicUrl,
      teamPhotoUrl: row.careTeamMember?.photoUrl ?? null,
      inTeam: row.careTeamMember?.isVisible ?? false,
      sortOrder: row.careTeamMember?.sortOrder ?? 0,
      // Picked earlier but since unpublished or suspended: stays out of the showcase.
      canAppear:
        row.isPublished &&
        row.verificationStatus === 'APPROVED' &&
        (row.user.status === 'ACTIVE' || row.user.status === 'PENDING'),
    }));

    const addedByHand = manualRows.map((row) => ({
      kind: 'manual' as const,
      memberId: row.id as string | null,
      staffProfileId: null,
      name: row.name ?? '',
      speciality: row.speciality,
      rating: 0,
      profilePicUrl: null,
      teamPhotoUrl: row.photoUrl,
      inTeam: row.isVisible,
      sortOrder: row.sortOrder,
      canAppear: true,
    }));

    const providers = [...fromProviders, ...addedByHand].sort(
      (a, b) =>
        Number(b.inTeam) - Number(a.inTeam) ||
        (a.inTeam ? a.sortOrder - b.sortOrder : 0) ||
        a.name.localeCompare(b.name),
    );

    res.json({ status: 'success', data: { providers } });
  }),
);

// Registered before '/:staffProfileId' so the id param does not swallow it.
router.put(
  '/order',
  validate(orderSchema),
  handle(async (req, res) => {
    const members: { kind: 'provider' | 'manual'; id: string }[] =
      req.body.members ??
      (req.body.staffProfileIds as string[]).map((id) => ({ kind: 'provider' as const, id }));
    await prisma.$transaction(
      members.map(({ kind, id }, sortOrder) =>
        prisma.careTeamMember.updateMany({
          where: kind === 'provider' ? { staffProfileId: id } : { id, staffProfileId: null },
          data: { sortOrder },
        }),
      ),
    );
    res.json({ status: 'success', data: { updated: members.length } });
  }),
);

/** Add someone by hand who has no provider account. On the team straight away unless isVisible is false. */
router.post(
  '/manual',
  validate(createManualSchema),
  handle(async (req, res) => {
    const { category: staffType, name, speciality, photoUrl, isVisible } = req.body as {
      category: StaffType;
      name: string;
      speciality?: string | null;
      photoUrl?: string | null;
      isVisible?: boolean;
    };

    const member = await prisma.careTeamMember.create({
      data: {
        category: staffType,
        name,
        speciality: speciality || null,
        photoUrl: photoUrl || null,
        isVisible: isVisible ?? true,
        sortOrder: await nextSortOrder(staffType),
      },
      select: manualSelect,
    });

    res.status(201).json({ status: 'success', data: { member } });
  }),
);

router.patch(
  '/manual/:memberId',
  validate(updateManualSchema),
  handle(async (req, res) => {
    const { name, speciality, photoUrl, isVisible } = req.body as {
      name?: string;
      speciality?: string | null;
      photoUrl?: string | null;
      isVisible?: boolean;
    };

    const existing = await prisma.careTeamMember.findFirst({
      where: { id: req.params.memberId, staffProfileId: null },
      select: { id: true },
    });
    if (!existing) throw new NotFoundError('Care team member not found');

    const member = await prisma.careTeamMember.update({
      where: { id: existing.id },
      data: {
        ...(name !== undefined ? { name } : {}),
        ...(speciality !== undefined ? { speciality: speciality || null } : {}),
        ...(photoUrl !== undefined ? { photoUrl: photoUrl || null } : {}),
        ...(isVisible !== undefined ? { isVisible } : {}),
      },
      select: manualSelect,
    });

    res.json({ status: 'success', data: { member } });
  }),
);

router.delete(
  '/manual/:memberId',
  validate(manualIdSchema),
  handle(async (req, res) => {
    // Only hand-added members: a provider is taken off the team with isVisible instead.
    const { count } = await prisma.careTeamMember.deleteMany({
      where: { id: req.params.memberId, staffProfileId: null },
    });
    if (count === 0) throw new NotFoundError('Care team member not found');
    res.json({ status: 'success', data: { deleted: true } });
  }),
);

router.put(
  '/:staffProfileId',
  validate(updateSchema),
  handle(async (req, res) => {
    const staffProfileId = req.params.staffProfileId;
    const { isVisible, photoUrl } = req.body as { isVisible?: boolean; photoUrl?: string | null };

    const staff = await prisma.staffProfile.findFirst({
      where: { id: staffProfileId, staffType: { in: TEAM_CATEGORIES } },
      select: { staffType: true },
    });
    if (!staff) throw new NotFoundError('Provider not found');

    const member = await prisma.careTeamMember.upsert({
      where: { staffProfileId },
      // Uploading a photo first shouldn't put someone on the team by itself.
      create: {
        staffProfileId,
        isVisible: isVisible ?? false,
        photoUrl: photoUrl ?? null,
        sortOrder: await nextSortOrder(staff.staffType),
      },
      update: {
        ...(isVisible !== undefined ? { isVisible } : {}),
        ...(photoUrl !== undefined ? { photoUrl } : {}),
      },
      select: { isVisible: true, photoUrl: true, sortOrder: true },
    });

    res.json({ status: 'success', data: { member } });
  }),
);

export default router;
