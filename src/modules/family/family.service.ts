import prisma from '../../utils/prisma';
import { NotFoundError, BadRequestError, ForbiddenError, ConflictError } from '../../utils/errors';
import logger from '../../utils/logger';

export class FamilyService {
  /**
   * Add a family member by phone number.
   * Validates the member exists and prevents duplicates.
   */
  static async addMember(primaryUserId: string, data: { memberPhone: string; relationship: string; canViewEMR?: boolean }) {
    const memberUser = await prisma.user.findUnique({
      where: { phone: data.memberPhone },
    });

    if (!memberUser) {
      throw new NotFoundError('No registered user found with this phone number. They must register on DOCNITY first.');
    }

    if (memberUser.id === primaryUserId) {
      throw new BadRequestError('You cannot add yourself as a family member.');
    }

    const existingLink = await prisma.familyMember.findFirst({
      where: {
        primaryUserId,
        memberUserId: memberUser.id,
      },
    });

    if (existingLink) {
      throw new ConflictError('This person is already linked as a family member.');
    }

    const member = await prisma.familyMember.create({
      data: {
        primaryUserId,
        memberUserId: memberUser.id,
        relationship: data.relationship,
        canViewEMR: data.canViewEMR || false,
      },
      include: {
        memberUser: { select: { name: true, phone: true, email: true } },
      },
    });

    logger.info(`Family member added: ${memberUser.id} linked to ${primaryUserId} as ${data.relationship}`);
    return member;
  }

  /**
   * Get all family members for the current user.
   */
  static async getMembers(primaryUserId: string) {
    return prisma.familyMember.findMany({
      where: { primaryUserId },
      include: {
        memberUser: { select: { name: true, phone: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Update a family member's relationship or EMR permissions.
   */
  static async updateMember(primaryUserId: string, memberId: string, data: { relationship?: string; canViewEMR?: boolean }) {
    const member = await prisma.familyMember.findUnique({
      where: { id: memberId },
    });

    if (!member) throw new NotFoundError('Family member link not found.');

    if (member.primaryUserId !== primaryUserId) {
      throw new ForbiddenError('You can only update your own family member links.');
    }

    const updatedMember = await prisma.familyMember.update({
      where: { id: memberId },
      data: {
        ...(data.relationship !== undefined && { relationship: data.relationship }),
        ...(data.canViewEMR !== undefined && { canViewEMR: data.canViewEMR }),
      },
      include: {
        memberUser: { select: { name: true, phone: true } },
      },
    });

    logger.info(`Family member ${memberId} updated by user ${primaryUserId}`);
    return updatedMember;
  }

  /**
   * Remove a family member link.
   */
  static async removeMember(primaryUserId: string, memberId: string) {
    const member = await prisma.familyMember.findUnique({
      where: { id: memberId },
    });

    if (!member) throw new NotFoundError('Family member link not found.');

    if (member.primaryUserId !== primaryUserId) {
      throw new ForbiddenError('You can only remove your own family member links.');
    }

    await prisma.familyMember.delete({
      where: { id: memberId },
    });

    logger.info(`Family member ${memberId} removed by user ${primaryUserId}`);
    return { message: 'Family member removed successfully' };
  }
}
