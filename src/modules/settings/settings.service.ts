import prisma from '../../utils/prisma';
import config from '../../config';
import { resolveMediaReference } from '../../utils/media-reference';

/**
 * Platform-wide key/value configuration the admin edits at runtime.
 *
 * Backed by the existing `AppConfig` table rather than a new one: the admin
 * panel already wrote `UPI_QR_URL` there via POST /admin/config/upi-qr, and
 * `payments.service.ts` reads that same key for QR payments. Introducing a
 * second store would have meant the provider app and the payments module
 * disagreeing about which QR is current.
 */
export const SETTING_KEYS = {
  /** Image URL / S3 key of the UPI QR. Shared with the payments module. */
  PAYMENT_QR_URL: 'UPI_QR_URL',
  /** UPI id used to build the payment intent with the exact amount. */
  PAYMENT_UPI_ID: 'UPI_ID',
  /** Payee name shown in the UPI intent. */
  PAYMENT_PAYEE_NAME: 'UPI_PAYEE_NAME',
  /** Percentage taken off a multi-visit plan, e.g. "10" for 10%. */
  PLAN_DISCOUNT_PERCENT: 'PLAN_DISCOUNT_PERCENT',
  /** Flat platform fee added to a booking, in rupees. */
  PLATFORM_FEE: 'PLATFORM_FEE',
  /** S3 key (or full URL) of the brand logo printed on prescriptions. */
  BRAND_LOGO: 'BRAND_LOGO',
  /** Brand name printed on prescriptions, e.g. "Docnity". */
  BRAND_NAME: 'BRAND_NAME',
  /** Line under the brand name, e.g. "Digital Health Platform". */
  BRAND_TAGLINE: 'BRAND_TAGLINE',
  /** Docnity's commission % per provider role (doctors have their own fees). */
  COMMISSION_NURSE: 'COMMISSION_PERCENT_NURSE',
  COMMISSION_PHYSIO: 'COMMISSION_PERCENT_PHYSIO',
  COMMISSION_CARETAKER: 'COMMISSION_PERCENT_CARETAKER',
  COMMISSION_LAB: 'COMMISSION_PERCENT_LAB',
  COMMISSION_PHARMACY: 'COMMISSION_PERCENT_PHARMACY',
} as const;

/** Provider roles whose payout is a commission split set by the admin. */
export type CommissionRole = 'NURSE' | 'PHYSIO' | 'CARETAKER' | 'LAB' | 'PHARMACY';

export const COMMISSION_ROLES: CommissionRole[] = ['NURSE', 'PHYSIO', 'CARETAKER', 'LAB', 'PHARMACY'];

const COMMISSION_KEY: Record<CommissionRole, string> = {
  NURSE: SETTING_KEYS.COMMISSION_NURSE,
  PHYSIO: SETTING_KEYS.COMMISSION_PHYSIO,
  CARETAKER: SETTING_KEYS.COMMISSION_CARETAKER,
  LAB: SETTING_KEYS.COMMISSION_LAB,
  PHARMACY: SETTING_KEYS.COMMISSION_PHARMACY,
};

/** Docnity's commission until an admin sets one: the old fixed 80/20 split. */
export const DEFAULT_COMMISSION_PERCENT = 20;

/** Which commission applies to a service booking, by its service type. */
export function commissionRoleForService(serviceType?: string | null): CommissionRole | null {
  switch (serviceType) {
    case 'NURSE_VISIT':
    case 'INJECTION':
      return 'NURSE';
    case 'PHYSIOTHERAPY':
      return 'PHYSIO';
    case 'CARETAKER':
      return 'CARETAKER';
    case 'LAB_TEST':
      return 'LAB';
    case 'MEDICINE_ORDER':
      return 'PHARMACY';
    default:
      return null;
  }
}

export type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

export class SettingsService {
  static async get(key: string): Promise<string | null> {
    const row = await prisma.appConfig.findUnique({ where: { key } });
    return row?.value ?? null;
  }

  /** All requested settings as a plain object; missing keys are simply absent. */
  static async getMany(keys: string[]): Promise<Record<string, string>> {
    if (keys.length === 0) return {};
    const rows = await prisma.appConfig.findMany({ where: { key: { in: keys } } });
    return rows.reduce<Record<string, string>>((acc, r) => {
      acc[r.key] = r.value;
      return acc;
    }, {});
  }

  /** Upsert. An empty value clears the setting rather than storing blank text. */
  static async set(key: string, value: string | null): Promise<void> {
    const trimmed = (value ?? '').trim();
    if (!trimmed) {
      await prisma.appConfig.deleteMany({ where: { key } });
      return;
    }
    await prisma.appConfig.upsert({
      where: { key },
      update: { value: trimmed },
      create: { key, value: trimmed },
    });
  }

  /** The payment block the provider app renders at collection time. */
  /**
   * The rates used to price a booking.
   *
   * These were hardcoded in the app — a 10% discount in one step widget, 14% in
   * another, 0% in a third — so the figure a patient saw depended on which
   * screen they were looking at. Holding them here makes one number
   * authoritative and lets an admin change it without a release.
   */
  static async getPricingConfig(): Promise<{
    discountPercent: number;
    platformFee: number;
  }> {
    const values = await this.getMany([
      SETTING_KEYS.PLAN_DISCOUNT_PERCENT,
      SETTING_KEYS.PLATFORM_FEE,
    ]);

    const percent = Number(values[SETTING_KEYS.PLAN_DISCOUNT_PERCENT]);
    const fee = Number(values[SETTING_KEYS.PLATFORM_FEE]);

    return {
      // Clamped: a negative or >100% discount would invert the bill.
      discountPercent:
        Number.isFinite(percent) && percent > 0 ? Math.min(percent, 100) : 0,
      platformFee: Number.isFinite(fee) && fee > 0 ? fee : 0,
    };
  }

  /** Docnity's commission % for each non-doctor provider role. */
  static async getCommissionConfig(): Promise<Record<CommissionRole, number>> {
    const values = await this.getMany(Object.values(COMMISSION_KEY));
    const out = {} as Record<CommissionRole, number>;
    for (const role of COMMISSION_ROLES) {
      const n = Number(values[COMMISSION_KEY[role]]);
      out[role] = Number.isFinite(n) && n >= 0 && n <= 100 ? n : DEFAULT_COMMISSION_PERCENT;
    }
    return out;
  }

  static async setCommissionPercent(role: CommissionRole, percent: number): Promise<void> {
    await this.set(COMMISSION_KEY[role], String(percent));
  }

  /**
   * Share of the booking amount the provider earns, 0–1. Read at the moment a
   * visit completes, so changing the commission never alters past earnings.
   * Unknown roles keep the original 80% share.
   */
  static async payoutShare(
    role: CommissionRole | null,
    owner?: { staffId?: string | null; vendorId?: string | null }
  ): Promise<number> {
    // A provider's own commission, when the admin set one, wins.
    const override = owner ? await this.providerCommissionOverride(owner) : null;
    if (override != null) return Math.max(0, Math.min(1, 1 - override / 100));
    if (!role) return 1 - DEFAULT_COMMISSION_PERCENT / 100;
    const config = await this.getCommissionConfig();
    return Math.max(0, Math.min(1, 1 - config[role] / 100));
  }

  /**
   * The commission % an admin set for one provider, or null for "use the
   * role default". Read with plain SQL so it also works — returning null —
   * on a database where the commissionPercent column has not been added yet.
   */
  static async providerCommissionOverride(owner: {
    staffId?: string | null;
    vendorId?: string | null;
  }): Promise<number | null> {
    try {
      let rows: { c: unknown }[] = [];
      if (owner.staffId) {
        rows = await prisma.$queryRaw<{ c: unknown }[]>`SELECT "commissionPercent" AS c FROM "staff_profiles" WHERE "id" = ${owner.staffId}`;
      } else if (owner.vendorId) {
        rows = await prisma.$queryRaw<{ c: unknown }[]>`SELECT "commissionPercent" AS c FROM "vendor_profiles" WHERE "id" = ${owner.vendorId}`;
      }
      const v = rows[0]?.c;
      if (v === null || v === undefined) return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
    } catch {
      return null;
    }
  }

  /** Role a staff/vendor profile is paid under, from its type. */
  static roleForProfile(kind: 'STAFF' | 'VENDOR', type?: string | null): CommissionRole | null {
    const t = (type ?? '').toUpperCase();
    if (kind === 'VENDOR') return t.includes('LAB') ? 'LAB' : t.includes('PHARM') ? 'PHARMACY' : null;
    switch (t) {
      case 'NURSE':
        return 'NURSE';
      case 'PHYSIOTHERAPIST':
        return 'PHYSIO';
      case 'CARETAKER':
        return 'CARETAKER';
      case 'LAB_TECHNICIAN':
        return 'LAB';
      case 'PHARMACY_VENDOR':
        return 'PHARMACY';
      default:
        return null;
    }
  }

  /** What the admin sees for one provider: their override and the role default. */
  static async getProviderCommission(kind: 'STAFF' | 'VENDOR', id: string) {
    const profile =
      kind === 'STAFF'
        ? await prisma.staffProfile.findUnique({ where: { id }, select: { id: true, staffType: true } })
        : await prisma.vendorProfile.findUnique({ where: { id }, select: { id: true, businessType: true } });
    if (!profile) return null;
    const type = 'staffType' in profile ? String(profile.staffType) : (profile as { businessType?: string | null }).businessType;
    const role = this.roleForProfile(kind, type);
    const config = await this.getCommissionConfig();
    const override = await this.providerCommissionOverride(
      kind === 'STAFF' ? { staffId: id } : { vendorId: id }
    );
    return {
      role,
      // Doctors are paid their own fee and are not set here.
      supported: role !== null,
      roleDefault: role ? config[role] : DEFAULT_COMMISSION_PERCENT,
      override,
      effective: override ?? (role ? config[role] : DEFAULT_COMMISSION_PERCENT),
    };
  }

  /** Sets (or, with null, clears) one provider's commission %. */
  static async setProviderCommission(kind: 'STAFF' | 'VENDOR', id: string, percent: number | null) {
    const value = percent === null ? null : Math.round(percent * 100) / 100;
    const updated =
      kind === 'STAFF'
        ? await prisma.$executeRaw`UPDATE "staff_profiles" SET "commissionPercent" = ${value} WHERE "id" = ${id}`
        : await prisma.$executeRaw`UPDATE "vendor_profiles" SET "commissionPercent" = ${value} WHERE "id" = ${id}`;
    return updated > 0;
  }

  static async getPaymentConfig(): Promise<{
    qrImageUrl: string | null;
    upiId: string | null;
    payeeName: string | null;
  }> {
    const values = await this.getMany([
      SETTING_KEYS.PAYMENT_QR_URL,
      SETTING_KEYS.PAYMENT_UPI_ID,
      SETTING_KEYS.PAYMENT_PAYEE_NAME,
    ]);
    return {
      qrImageUrl: values[SETTING_KEYS.PAYMENT_QR_URL] ?? null,
      upiId: values[SETTING_KEYS.PAYMENT_UPI_ID] ?? null,
      payeeName: values[SETTING_KEYS.PAYMENT_PAYEE_NAME] ?? null,
    };
  }
}

export interface BrandingConfig {
  /** What is stored: an S3 key or a pasted URL. The admin form edits this. */
  logo: string | null;
  /** `logo` as a fetchable URL, for the apps. */
  logoUrl: string | null;
  brandName: string | null;
  tagline: string | null;
}

export async function getBrandingConfig(): Promise<BrandingConfig> {
  const values = await SettingsService.getMany([
    SETTING_KEYS.BRAND_LOGO,
    SETTING_KEYS.BRAND_NAME,
    SETTING_KEYS.BRAND_TAGLINE,
  ]);
  const logo = values[SETTING_KEYS.BRAND_LOGO] ?? null;
  return {
    logo,
    logoUrl: logo
      ? resolveMediaReference(logo, config.MEDIA_CDN_BASE_URL, config.S3_PUBLIC_BASE_URL)
      : null,
    brandName: values[SETTING_KEYS.BRAND_NAME] ?? null,
    tagline: values[SETTING_KEYS.BRAND_TAGLINE] ?? null,
  };
}

export default SettingsService;
