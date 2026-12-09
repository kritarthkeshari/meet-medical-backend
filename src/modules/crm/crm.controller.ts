import { Request, Response, NextFunction } from 'express';
import { CrmService } from './crm.service';
import { logAudit } from '../../utils/logger';

export class CrmController {
  static async createLead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const lead = await CrmService.createLead(req.body);

      logAudit('CREATE_CRM_LEAD', req.user!.id, `Created CRM lead ${lead.id} for ${lead.name}`, req.ip);

      res.status(201).json({
        status: 'success',
        data: { lead },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getLeads(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await CrmService.getLeads(req.query as any);

      res.status(200).json({
        status: 'success',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getLeadById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const lead = await CrmService.getLeadById(id);

      res.status(200).json({
        status: 'success',
        data: { lead },
      });
    } catch (error) {
      next(error);
    }
  }

  static async updateLead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const lead = await CrmService.updateLead(id, req.body);

      logAudit('UPDATE_CRM_LEAD', req.user!.id, `Updated CRM lead ${id}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: 'Lead updated successfully',
        data: { lead },
      });
    } catch (error) {
      next(error);
    }
  }

  static async deleteLead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const result = await CrmService.deleteLead(id);

      logAudit('DELETE_CRM_LEAD', req.user!.id, `Deleted CRM lead ${id}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: result.message,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getLeadStats(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const stats = await CrmService.getLeadStats();

      res.status(200).json({
        status: 'success',
        data: { stats },
      });
    } catch (error) {
      next(error);
    }
  }
}
