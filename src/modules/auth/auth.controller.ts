import { Request, Response, NextFunction } from 'express';
import { AuthService } from './auth.service';
import { logAudit } from '../../utils/logger';
import { recordLogin } from '../access-control/activity.service';

export class AuthController {
  static async register(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await AuthService.register(req.body);
      
      // Compliance: Log audit event for account creation
      logAudit('REGISTER', result.user.id, `User registered (ACTIVE) with phone: ${result.user.phone}`, req.ip);

      res.status(201).json({
        status: 'success',
        message: 'Registration successful.',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  static async login(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { phone, email, password, fcmToken, deviceType } = req.body;
      const identifier = phone || email;
      const result = await AuthService.login(identifier, password, fcmToken, deviceType, req.headers);
      
      logAudit('LOGIN_PASSWORD', result.user.id, 'User logged in via password', req.ip);
      recordLogin(result.user.id, result.user.role, req);

      res.status(200).json({
        status: 'success',
        message: 'Login successful',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  static async requestOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { phone } = req.body;
      const result = await AuthService.requestOtp(phone);
      
      res.status(200).json({
        status: 'success',
        message: result.message,
      });
    } catch (error) {
      next(error);
    }
  }

  static async verifyOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { idToken } = req.body;
      const result = await AuthService.verifyOtp(idToken);
      
      logAudit('LOGIN_OTP', result.user.id, 'User logged in via Firebase OTP verification', req.ip);
      recordLogin(result.user.id, result.user.role, req);

      res.status(200).json({
        status: 'success',
        message: 'Login successful',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  static async resetPassword(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { idToken, newPassword } = req.body;
      const result = await AuthService.resetPassword(idToken, newPassword);

      res.status(200).json({
        status: 'success',
        message: result.message,
      });
    } catch (error) {
      next(error);
    }
  }

}
