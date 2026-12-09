import { Request, Response, NextFunction } from 'express';
import { FamilyService } from './family.service';
import { logAudit } from '../../utils/logger';

export class FamilyController {
  static async addMember(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const member = await FamilyService.addMember(req.user!.id, req.body);

      logAudit('ADD_FAMILY_MEMBER', req.user!.id, `Added family member: ${member.memberUserId} as ${req.body.relationship}`, req.ip);

      res.status(201).json({
        status: 'success',
        data: { member },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getMembers(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const members = await FamilyService.getMembers(req.user!.id);

      res.status(200).json({
        status: 'success',
        data: { members },
      });
    } catch (error) {
      next(error);
    }
  }

  static async updateMember(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const member = await FamilyService.updateMember(req.user!.id, id, req.body);

      logAudit('UPDATE_FAMILY_MEMBER', req.user!.id, `Updated family member ${id}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: 'Family member updated',
        data: { member },
      });
    } catch (error) {
      next(error);
    }
  }

  static async removeMember(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const result = await FamilyService.removeMember(req.user!.id, id);

      logAudit('REMOVE_FAMILY_MEMBER', req.user!.id, `Removed family member link ${id}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: result.message,
      });
    } catch (error) {
      next(error);
    }
  }
}
