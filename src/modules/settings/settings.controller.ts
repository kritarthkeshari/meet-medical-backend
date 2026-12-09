import { Request, Response, NextFunction } from 'express';
import SettingsService, { SETTING_KEYS, getBrandingConfig } from './settings.service';
import { COMMISSION_ROLES, CommissionRole } from './settings.service';
import { ServiceSlidersService } from './service-sliders.service';
import { SLIDER_PLACEMENTS } from './service-sliders.config';
import { BadRequestError } from '../../utils/errors';
import { EmergencySafetyCheckService } from './emergency-safety-check';

export class SettingsController {
  /** Emergency Safety Check shown before a Doctor Home Visit. Public: the app reads it before sign-in. */
  static async getEmergencySafetyCheck(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ status: 'success', data: await EmergencySafetyCheckService.get() });
    } catch (error) { next(error); }
  }

  static async adminSetEmergencySafetyCheck(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(200).json({ status: 'success', data: await EmergencySafetyCheckService.save(req.body) });
    } catch (error) { next(error); }
  }

  static async getServiceSlider(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const placement = ServiceSlidersService.placement(String(req.query.placement || 'ALL_SERVICES'));
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ status: 'success', data: { placement, ...await ServiceSlidersService.publicGet(placement) } });
    } catch (error) { next(error); }
  }

  static async adminGetServiceSliders(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const placements = await Promise.all(SLIDER_PLACEMENTS.map(async placement => ({ placement, ...await ServiceSlidersService.get(placement) })));
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ status: 'success', data: { placements } });
    } catch (error) { next(error); }
  }

  static async adminSetServiceSlider(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const placement = ServiceSlidersService.placement(req.params.placement);
      const config = await ServiceSlidersService.save(placement, req.body);
      res.status(200).json({ status: 'success', data: { placement, ...config } });
    } catch (error) { next(error); }
  }

  /**
   * Payment collection details for the provider apps.
   *
   * The nurse payment screen previously built a hardcoded
   * `upi://pay?pa=docnity@bank` string, so money collected in person went
   * nowhere real. Providers now render whatever the admin configured.
   */
  /**
   * Booking rates. Public: the app needs them to price a plan before the
   * patient has signed in to anything.
   */
  static async adminGetCommissionConfig(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(200).json({ status: 'success', data: await SettingsService.getCommissionConfig() });
    } catch (error) {
      next(error);
    }
  }

  /** Body: any of { NURSE, PHYSIO, CARETAKER, LAB, PHARMACY } as a percent 0–100. */
  static async adminSetCommissionConfig(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = req.body ?? {};
      const updates: [CommissionRole, number][] = [];
      for (const role of COMMISSION_ROLES) {
        if (body[role] === undefined || body[role] === null || body[role] === '') continue;
        const pct = Number(body[role]);
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
          throw new BadRequestError(`Commission for ${role.toLowerCase()} must be between 0 and 100 percent.`);
        }
        updates.push([role, Math.round(pct * 100) / 100]);
      }
      if (updates.length === 0) throw new BadRequestError('Send at least one commission to update.');
      for (const [role, pct] of updates) await SettingsService.setCommissionPercent(role, pct);
      res.status(200).json({ status: 'success', data: await SettingsService.getCommissionConfig() });
    } catch (error) {
      next(error);
    }
  }

  private static providerKind(raw: string): 'STAFF' | 'VENDOR' {
    const k = String(raw || '').toUpperCase();
    if (k !== 'STAFF' && k !== 'VENDOR') throw new BadRequestError('Provider kind must be staff or vendor.');
    return k;
  }

  static async adminGetProviderCommission(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await SettingsService.getProviderCommission(
        SettingsController.providerKind(req.params.kind),
        req.params.id
      );
      if (!data) throw new BadRequestError('Provider not found.');
      res.status(200).json({ status: 'success', data });
    } catch (error) {
      next(error);
    }
  }

  /** Body: { percent: number | null } — null goes back to the role default. */
  static async adminSetProviderCommission(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const kind = SettingsController.providerKind(req.params.kind);
      const raw = req.body?.percent;
      let percent: number | null = null;
      if (raw !== null && raw !== undefined && raw !== '') {
        percent = Number(raw);
        if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
          throw new BadRequestError('Commission must be between 0 and 100 percent.');
        }
      }
      try {
        const ok = await SettingsService.setProviderCommission(kind, req.params.id, percent);
        if (!ok) throw new BadRequestError('Provider not found.');
      } catch (e) {
        if (e instanceof BadRequestError) throw e;
        throw new BadRequestError(
          'Per-provider commission is not enabled on this database yet (the commissionPercent column is missing).'
        );
      }
      res.status(200).json({
        status: 'success',
        data: await SettingsService.getProviderCommission(kind, req.params.id),
      });
    } catch (error) {
      next(error);
    }
  }

  static async getPricingConfig(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const config = await SettingsService.getPricingConfig();
      res.status(200).json({ status: 'success', data: config });
    } catch (error) {
      next(error);
    }
  }

  static async adminSetPricingConfig(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { discountPercent, platformFee } = req.body;

      const percent = Number(discountPercent);
      if (discountPercent !== undefined && (!Number.isFinite(percent) || percent < 0 || percent > 100)) {
        throw new BadRequestError('The discount must be between 0 and 100 percent.');
      }
      const fee = Number(platformFee);
      if (platformFee !== undefined && (!Number.isFinite(fee) || fee < 0)) {
        throw new BadRequestError('The platform fee cannot be negative.');
      }

      if (discountPercent !== undefined) {
        await SettingsService.set(SETTING_KEYS.PLAN_DISCOUNT_PERCENT, String(percent));
      }
      if (platformFee !== undefined) {
        await SettingsService.set(SETTING_KEYS.PLATFORM_FEE, String(fee));
      }

      res.status(200).json({
        status: 'success',
        data: await SettingsService.getPricingConfig(),
      });
    } catch (error) {
      next(error);
    }
  }

  static async getPaymentConfig(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const config = await SettingsService.getPaymentConfig();
      res.status(200).json({ status: 'success', data: config });
    } catch (error) {
      next(error);
    }
  }

  /** Admin read — same payload, kept separate so the route can be restricted. */
  static async adminGetPaymentConfig(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const config = await SettingsService.getPaymentConfig();
      res.status(200).json({ status: 'success', data: config });
    } catch (error) {
      next(error);
    }
  }

  static async adminSetPaymentConfig(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { qrImageUrl, upiId, payeeName } = req.body ?? {};

      // Only touch the keys actually present, so a partial save from the admin
      // form does not silently wipe the other fields.
      if (qrImageUrl !== undefined) {
        await SettingsService.set(SETTING_KEYS.PAYMENT_QR_URL, qrImageUrl);
      }
      if (upiId !== undefined) {
        await SettingsService.set(SETTING_KEYS.PAYMENT_UPI_ID, upiId);
      }
      if (payeeName !== undefined) {
        await SettingsService.set(SETTING_KEYS.PAYMENT_PAYEE_NAME, payeeName);
      }

      const config = await SettingsService.getPaymentConfig();
      res.status(200).json({ status: 'success', data: config });
    } catch (error) {
      next(error);
    }
  }

  /** Public: the apps print this on prescriptions. */
  static async getBrandingConfig(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ status: 'success', data: await getBrandingConfig() });
    } catch (error) {
      next(error);
    }
  }

  static async adminSetBrandingConfig(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { logo, brandName, tagline } = req.body ?? {};
      for (const [field, value] of Object.entries({ logo, brandName, tagline })) {
        if (value !== undefined && value !== null && typeof value !== 'string') {
          throw new BadRequestError(`${field} must be text.`);
        }
      }

      // Only the keys present are touched, so a partial save keeps the rest.
      if (logo !== undefined) await SettingsService.set(SETTING_KEYS.BRAND_LOGO, logo);
      if (brandName !== undefined) await SettingsService.set(SETTING_KEYS.BRAND_NAME, brandName);
      if (tagline !== undefined) await SettingsService.set(SETTING_KEYS.BRAND_TAGLINE, tagline);

      res.status(200).json({ status: 'success', data: await getBrandingConfig() });
    } catch (error) {
      next(error);
    }
  }
}

export default SettingsController;
