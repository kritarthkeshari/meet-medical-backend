import { Request, Response, NextFunction } from 'express';
import { EMRService } from './emr.service';
import { logAudit } from '../../utils/logger';

export class EMRController {
  static async createRecord(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const record = await EMRService.createRecord(req.user!.id, req.body);
      
      logAudit('CREATE_EMR', req.user!.id, `EMR entry created for patient: ${req.body.patientId}`, req.ip);

      res.status(201).json({
        status: 'success',
        message: 'EMR record created and encrypted successfully',
        data: { record },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getPatientEMR(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { patientId } = req.params;
      const records = await EMRService.getPatientRecords(req.user!.id, req.user!.role, patientId);

      logAudit('READ_EMR', req.user!.id, `Accessed patient EMR: ${patientId}`, req.ip);

      res.status(200).json({
        status: 'success',
        data: { records },
      });
    } catch (error) {
      next(error);
    }
  }
}
