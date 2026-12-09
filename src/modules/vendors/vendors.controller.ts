import { Request, Response } from 'express';
import { VendorsService } from './vendors.service';
import logger from '../../utils/logger';

export class VendorsController {
  static async onboard(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, message: 'Unauthorized: User authentication required' });
      }
      const data = req.body;

      if (!data.companyName) {
        return res.status(400).json({ success: false, message: 'companyName is required' });
      }

      const vendor = await VendorsService.onboardVendor(userId, data);
      return res.status(201).json({ success: true, data: vendor, message: 'Vendor profile created' });
    } catch (error) {
      if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ success: false, message: (error as Error).message });
      logger.error(`Error in Vendor onboarding: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async getProfile(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, message: 'Unauthorized: User authentication required' });
      }
      const vendor = await VendorsService.getVendorProfile(userId);
      return res.status(200).json({ success: true, data: vendor });
    } catch (error: any) {
      if (error.name === 'NotFoundError') {
        return res.status(404).json({ success: false, message: error.message });
      }
      logger.error(`Error getting vendor profile: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async updateProfile(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, message: 'Unauthorized: User authentication required' });
      }
      const data = req.body;
      const updated = await VendorsService.updateVendorProfile(userId, data);
      return res.status(200).json({ success: true, data: updated, message: 'Profile updated' });
    } catch (error) {
      logger.error(`Error updating vendor profile: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async listAllVendors(req: Request, res: Response) {
    try {
      // NOTE: In production, add Admin check middleware here
      const vendors = await VendorsService.getAllVendors();
      return res.status(200).json({ success: true, data: vendors });
    } catch (error) {
      logger.error(`Error listing vendors: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }
}
