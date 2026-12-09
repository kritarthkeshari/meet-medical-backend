import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';

type Client = Pick<Prisma.TransactionClient, 'staffProfile' | 'vendorProfile' | 'providerRequest' | 'providerRegistrationDraft'>;
export const registrationDraftSchema = z.object({ body: z.object({
  step: z.number().int().min(0).max(2), version: z.number().int().min(0),
  payload: z.object({ fields: z.record(z.string().max(5000)), extra: z.record(z.unknown()).default({}) }).strict(),
}).strict() });
export function assertSafeRegistrationDraft(payload: unknown) {
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > 128 * 1024) throw new BadRequestError('Registration draft is too large.');
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 12) throw new BadRequestError('Registration draft is too deeply nested.');
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (/password|otp|secret|token|authorization/i.test(key)) throw new BadRequestError('Passwords and verification credentials cannot be saved in a draft.');
      visit(child, depth + 1);
    }
  };
  visit(payload);
}
async function state(userId: string, db: Client) {
  const staff = await db.staffProfile.findUnique({ where: { userId }, include: {
    user: { select: { name: true, email: true, phone: true } }, documents: true, educations: true, doctorProfile: true,
  } });
  const vendor = staff ? null : await db.vendorProfile.findUnique({ where: { userId }, include: { user: { select: { name: true, email: true, phone: true } } } });
  if (!staff && !vendor) throw new NotFoundError('Provider account not found');
  const role = staff?.staffType ?? (vendor!.businessType === 'PHARMACY' ? 'PHARMACY' : 'LAB');
  if (!['DOCTOR','NURSE','PHYSIOTHERAPIST','CARETAKER','LAB','PHARMACY'].includes(role)) throw new BadRequestError('This role does not use provider registration.');
  let registration: any = {};
  try { registration = JSON.parse(staff?.registrationData || '{}'); } catch {}
  const reviewed = (staff?.verificationStatus ?? vendor!.approvalStatus) !== 'PENDING';
  const request = staff ? await db.providerRequest.findFirst({ where: { staffProfileId: staff.id }, select: { id: true } }) : null;
  const isSubmitted = reviewed || (staff ? !!request || registration.registrationSubmitted === true || staff.documents.length > 0 : !!(vendor!.address?.trim() && vendor!.taxId?.trim()));
  const saved = await db.providerRegistrationDraft.findUnique({ where: { userId } });
  return { role, isSubmitted, version: saved?.version ?? 0, step: saved?.step ?? 0,
    payload: saved?.payload ?? null, updatedAt: saved?.updatedAt ?? null,
    profile: staff ? {
      user: staff.user, addressText: staff.addressText, bio: staff.bio, dob: staff.dob, gender: staff.gender,
      nursingCouncilRegNo: registration.nursingCouncilRegNo, physioCouncilRegNo: registration.physioCouncilRegNo,
      experienceYears: registration.experienceYears, doctorProfile: staff.doctorProfile,
      documents: staff.documents, educations: staff.educations,
    } : { user: vendor!.user, companyName: vendor!.companyName, businessType: vendor!.businessType,
      address: vendor!.address, taxId: vendor!.taxId },
  };
}
export class ProviderRegistrationDraftService {
  static get(userId: string) { return state(userId, prisma); }
  static async save(userId: string, input: unknown) {
    const data = registrationDraftSchema.parse({ body: input }).body;
    assertSafeRegistrationDraft(data.payload);
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const current = await state(userId, tx);
      if (current.isSubmitted) throw new ConflictError('This application has already been submitted. Refresh its status.');
      // A timed-out response may already have committed. Replaying identical data is safe.
      if (current.step === data.step && isDeepStrictEqual(current.payload, data.payload)) return current;
      if (current.version !== data.version) throw new ConflictError('Registration changed on another device. Reload saved details before continuing.');
      const saved = await tx.providerRegistrationDraft.upsert({ where: { userId },
        create: { userId, role: current.role, step: data.step, payload: data.payload as Prisma.InputJsonObject },
        update: { step: data.step, payload: data.payload as Prisma.InputJsonObject, version: { increment: 1 } },
      });
      return { ...current, version: saved.version, step: saved.step, payload: saved.payload, updatedAt: saved.updatedAt };
    });
  }
}

/** Reject a final submission if another device edited the reviewed draft. */
export async function assertRegistrationDraftVersion(tx: Prisma.TransactionClient, userId: string, expected: unknown) {
  if (expected === undefined) return; // Existing released clients remain compatible.
  if (!Number.isInteger(expected) || Number(expected) < 1) throw new BadRequestError('Save your registration draft before submitting.');
  const saved = await tx.providerRegistrationDraft.findUnique({ where: { userId } });
  if (!saved || saved.version !== expected) throw new ConflictError('Registration changed after your review. Reload and review the latest details before submitting.');
}
