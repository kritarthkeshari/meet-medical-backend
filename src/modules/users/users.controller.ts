import { Request, Response, NextFunction } from 'express';
import { UsersService } from './users.service';
import { Role } from '@prisma/client';
import { logAudit } from '../../utils/logger';

export class UsersController {
  static async getSavedServices(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const services = await UsersService.getSavedServices(req.user!.id);
      res.status(200).json({ status: 'success', data: { services } });
    } catch (error) { next(error); }
  }

  static async saveService(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { kind, referenceId } = req.body ?? {};
      const saved = await UsersService.saveService(req.user!.id, kind, referenceId);
      res.status(200).json({ status: 'success', data: { saved } });
    } catch (error) { next(error); }
  }

  static async unsaveService(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await UsersService.unsaveService(req.user!.id, req.params.kind, req.params.referenceId);
      res.status(200).json({ status: 'success' });
    } catch (error) { next(error); }
  }
  static async getMe(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const profile = await UsersService.getProfile(req.user!.id);
      res.status(200).json({
        status: 'success',
        data: { profile },
      });
    } catch (error) {
      next(error);
    }
  }

  static async updateMyProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.id;
      const role = req.user!.role;
      let profile;

      if (role === Role.PATIENT) {
        profile = await UsersService.updatePatientProfile(userId, req.body);
      } else if (role === Role.STAFF) {
        profile = await UsersService.updateStaffProfile(userId, req.body);
      } else {
        res.status(400).json({
          status: 'error',
          message: `Profile updates are not supported for role: ${role}`,
        });
        return;
      }

      res.status(200).json({
        status: 'success',
        message: 'Profile updated successfully',
        data: { profile },
      });
    } catch (error) {
      next(error);
    }
  }

  static async updateMyLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.id;
      const { latitude, longitude } = req.body;
      const profile = await UsersService.updateLocation(userId, latitude, longitude);

      res.status(200).json({
        status: 'success',
        message: 'Location coordinate updated',
        data: { profile },
      });
    } catch (error) {
      next(error);
    }
  }

  static async verifyStaffProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { status } = req.body;
      const profile = await UsersService.verifyStaff(id, status);

      // Compliance: Log audit event for partner status modifications
      logAudit('STAFF_VERIFICATION', req.user!.id, `Updated staff profile ${id} status to ${status}`, req.ip);

      res.status(200).json({
        status: 'success',
        message: `Staff profile status updated to ${status}`,
        data: { profile },
      });
    } catch (error) {
      next(error);
    }
  }

  // --- Address Endpoints ---

  static async getAddresses(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const addresses = await UsersService.getAddresses(req.user!.id);
      res.status(200).json({ status: 'success', data: { addresses } });
    } catch (error) {
      next(error);
    }
  }

  static async addAddress(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const address = await UsersService.addAddress(req.user!.id, req.body);
      res.status(201).json({ status: 'success', data: { address } });
    } catch (error) {
      next(error);
    }
  }

  static async updateAddress(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const address = await UsersService.updateAddress(req.user!.id, req.params.id, req.body);
      res.status(200).json({ status: 'success', data: { address } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteAddress(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await UsersService.deleteAddress(req.user!.id, req.params.id);
      res.status(200).json({ status: 'success', message: 'Address deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  // --- Saved Patient Details Endpoints ---

  static async getSavedDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const details = await UsersService.getSavedDetails(req.user!.id);
      res.status(200).json({ status: 'success', data: { details } });
    } catch (error) {
      next(error);
    }
  }

  static async addSavedDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const detail = await UsersService.addSavedDetail(req.user!.id, req.body);
      res.status(201).json({ status: 'success', data: { detail } });
    } catch (error) {
      next(error);
    }
  }

  static async updateSavedDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const detail = await UsersService.updateSavedDetail(req.user!.id, req.params.id, req.body);
      res.status(200).json({ status: 'success', data: { detail } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteSavedDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await UsersService.deleteSavedDetail(req.user!.id, req.params.id);
      res.status(200).json({ status: 'success', message: 'Detail deleted successfully' });
    } catch (error) {
      next(error);
    }
  }
}
