import prisma from '../../utils/prisma';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import config from '../../config';
import { BadRequestError, ConflictError, NotFoundError, UnauthorizedError, ForbiddenError } from '../../utils/errors';
import { pageOf } from '../../utils/storefront';
import { decryptJSON, encryptJSON } from '../../utils/crypto';

/** Referral rows: PENDING until reviewed, then ACTIVE (approved) or REJECTED. */
export const REFERRAL_STATUSES = ['PENDING', 'ACTIVE', 'REJECTED'] as const;
export const FRANCHISE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED'] as const;
export const PAYOUT_STATUSES = ['PENDING', 'PAID', 'REJECTED'] as const;

/** Where a franchise wants its payouts sent: a UPI ID, or a bank account. Kept encrypted in `documents.payout`. */
export interface PayoutDetails { accountName: string; upiId?: string; accountNumber?: string; ifsc?: string; bankName?: string }
const payoutOf = (documents: any): PayoutDetails | null => {
  const saved = documents && typeof documents === 'object' ? documents.payout : null;
  if (typeof saved !== 'string') return null;
  try { return decryptJSON(saved) as PayoutDetails; } catch { return null; }
};

const cleanPayoutDetails = (raw: any): PayoutDetails | null => {
  if (!raw || typeof raw !== 'object') throw new BadRequestError('Enter your payout details.');
  const t = (v: any, max: number) => String(v ?? '').trim().slice(0, max);
  const accountName = t(raw.account_name, 120);
  const upiId = t(raw.upi_id, 80).toLowerCase();
  const accountNumber = t(raw.account_number, 20).replace(/\s+/g, '');
  const ifsc = t(raw.ifsc, 11).toUpperCase();
  const bankName = t(raw.bank_name, 120);
  if (!accountName && !upiId && !accountNumber && !ifsc && !bankName) return null; // cleared
  if (!accountName) throw new BadRequestError('Enter the account holder name.');
  if (upiId && !/^[a-z0-9._-]{2,256}@[a-z][a-z0-9.-]{1,64}$/.test(upiId)) throw new BadRequestError('Enter a valid UPI ID, for example name@bank.');
  if (accountNumber || ifsc) {
    if (!/^\d{9,18}$/.test(accountNumber)) throw new BadRequestError('Enter a valid bank account number (9 to 18 digits).');
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new BadRequestError('Enter a valid IFSC code, for example SBIN0001234.');
  }
  if (!upiId && !accountNumber) throw new BadRequestError('Enter a UPI ID or a bank account.');
  return { accountName, ...(upiId ? { upiId } : {}), ...(accountNumber ? { accountNumber, ifsc, bankName } : {}) };
};
/** Only the last digits leave the server for the franchise's own view. */
const maskedPayout = (p: PayoutDetails | null) => p && {
  account_name: p.accountName, upi_id: p.upiId || '', bank_name: p.bankName || '', ifsc: p.ifsc || '',
  account_last4: p.accountNumber ? p.accountNumber.slice(-4) : '',
};

const NOT_ACTIVE: Record<string, string> = {
  PENDING: 'Your application is still being reviewed. We will contact you once it is approved.',
  REJECTED: 'Your franchise application was not approved.',
  SUSPENDED: 'Your franchise account is suspended. Please contact support.',
};
/** Why a franchise in this status may not use the portal, or null if it may. */
export const blockedReason = (status: string): string | null => (status === 'APPROVED' ? null : NOT_ACTIVE[status] || 'Your franchise account is not active.');

// Flat commission credited to a franchise's wallet when an admin approves a
// patient or doctor it referred. Nothing is paid until that review.
const REFERRAL_COMMISSION: Record<'PATIENT' | 'DOCTOR', number> = { PATIENT: 50, DOCTOR: 150 };

const genReferralCode = (name: string): string => {
  const base = (name || 'FR').replace(/[^a-zA-Z]/g, '').slice(0, 4).toUpperCase() || 'FRAN';
  return `${base}${Math.floor(1000 + Math.random() * 9000)}`;
};

/** Franchise object in the legacy snake_case shape the frontend reads. */
const toPublicFranchise = (f: any) => ({
  id: f.id,
  name: f.name,
  email: f.email,
  phone: f.phone,
  business_name: f.businessName ?? '',
  partner_type: f.partnerType,
  address: f.address ?? '',
  city: f.city ?? '',
  state: f.state ?? '',
  pincode: f.pincode ?? '',
  payout_details: maskedPayout(payoutOf(f.documents)),
  referral_code: f.referralCode,
  zone_name: f.zoneName ?? '',
  zone_id: f.zoneId ?? '',
  status: f.status,
  tot_balance: Number(f.balance) || 0,
});

const walletRow = (w: any) => ({
  id: w.id,
  amount: Number(w.amount) || 0,
  amount_type: w.amountType,
  status: w.status,
  source_type: w.sourceType ?? null,
  note: w.note ?? null,
  created_at: w.createdAt,
});

const referralRow = (r: any) => ({
  id: r.id,
  source_type: r.sourceType ?? r.kind?.toLowerCase() ?? null,
  customer_name: r.customerName ?? (r.kind === 'PATIENT' ? r.name : null),
  doctor_name: r.doctorName ?? (r.kind === 'DOCTOR' ? r.name : null),
  lab_name: r.labName ?? null,
  referral_code: r.referralCode ?? null,
  status: r.status ?? null,
  commission: REFERRAL_COMMISSION[r.kind as 'PATIENT' | 'DOCTOR'] ?? 0,
});

const personRow = (r: any) => ({
  id: r.id,
  name: r.name ?? '',
  email: r.email ?? '',
  phone: r.phone ?? '',
  status: r.status ?? '',
  zone_id: r.zoneId ?? '',
});

export const FranchiseService = {
  signToken(franchiseId: string): string {
    return jwt.sign({ franchiseId, purpose: 'FRANCHISE' }, config.JWT_SECRET, {
      expiresIn: config.JWT_EXPIRES_IN as any,
    });
  },

  toPublicFranchise,

  async getById(id: string) {
    const f = await prisma.franchise.findUnique({ where: { id } });
    if (!f) throw new NotFoundError('Franchise not found.');
    return f;
  },

  async apply(payload: {
    name: string; email: string; phone: string; password: string;
    business_name?: string; partner_type?: string;
    address?: string; city?: string; state?: string; pincode?: string;
  }) {
    const name = (payload.name || '').trim();
    const email = (payload.email || '').trim().toLowerCase();
    const phone = (payload.phone || '').trim();
    if (!name || !email || !phone || !payload.password || payload.password.length < 6) {
      throw new BadRequestError('Name, email, phone and a password (min 6 chars) are required.');
    }
    const existing = await prisma.franchise.findUnique({ where: { email } });
    if (existing) throw new ConflictError('A franchise with this email already exists.');

    const passwordHash = await bcrypt.hash(payload.password, 10);
    let referralCode = genReferralCode(name);
    for (let i = 0; i < 6; i++) {
      const clash = await prisma.franchise.findUnique({ where: { referralCode } });
      if (!clash) break;
      referralCode = genReferralCode(name);
    }

    return prisma.franchise.create({
      data: {
        name, email, phone, passwordHash, referralCode,
        businessName: payload.business_name || null,
        partnerType: payload.partner_type || 'franchise',
        address: payload.address || null,
        city: payload.city || null,
        state: payload.state || null,
        pincode: payload.pincode || null,
        // An admin approves the application before the portal opens.
        status: 'PENDING',
      },
    });
  },

  async login(emailOrPhone: string, password: string) {
    const key = (emailOrPhone || '').trim();
    if (!key || !password) throw new BadRequestError('Email/phone and password are required.');
    const isEmail = key.includes('@');
    const f = isEmail
      ? await prisma.franchise.findUnique({ where: { email: key.toLowerCase() } })
      : await prisma.franchise.findFirst({ where: { phone: key } });
    if (!f) throw new UnauthorizedError('Invalid credentials.');
    const ok = await bcrypt.compare(password, f.passwordHash);
    if (!ok) throw new UnauthorizedError('Invalid credentials.');
    // Checked after the password, so the status is only told to the account holder.
    const blocked = blockedReason(f.status);
    if (blocked) throw new ForbiddenError(blocked);
    return { franchise: f, token: this.signToken(f.id) };
  },

  async applicationStatus(emailOrPhone: string) {
    const key = (emailOrPhone || '').trim();
    const isEmail = key.includes('@');
    const f = isEmail
      ? await prisma.franchise.findUnique({ where: { email: key.toLowerCase() } })
      : await prisma.franchise.findFirst({ where: { phone: key } });
    if (!f) throw new NotFoundError('No application found for that email or phone.');
    return { status: f.status, name: f.name, referral_code: f.referralCode };
  },

  async editProfile(id: string, payload: any) {
    const data: any = {};
    if (payload.name != null) data.name = String(payload.name).trim();
    if (payload.phone != null) data.phone = String(payload.phone).trim();
    if (payload.business_name != null) data.businessName = payload.business_name;
    if (payload.address != null) data.address = payload.address;
    if (payload.city != null) data.city = payload.city;
    if (payload.state != null) data.state = payload.state;
    if (payload.pincode != null) data.pincode = payload.pincode;
    if (payload.payout_details !== undefined) {
      const current = await this.getById(id);
      const docs = current.documents && typeof current.documents === 'object' && !Array.isArray(current.documents) ? { ...(current.documents as any) } : {};
      const next = payload.payout_details === null ? null : cleanPayoutDetails(payload.payout_details);
      if (next) docs.payout = encryptJSON(next); else delete docs.payout;
      data.documents = docs;
    }
    if (payload.password) data.passwordHash = await bcrypt.hash(String(payload.password), 10);
    return prisma.franchise.update({ where: { id }, data });
  },

  async dashboard(id: string) {
    const f = await this.getById(id);
    const [totalReferrals, totalPatients, totalDoctors, recentReferrals, recentWallet] = await Promise.all([
      prisma.franchiseReferral.count({ where: { franchiseId: id } }),
      prisma.franchiseReferral.count({ where: { franchiseId: id, kind: 'PATIENT' } }),
      prisma.franchiseReferral.count({ where: { franchiseId: id, kind: 'DOCTOR' } }),
      prisma.franchiseReferral.findMany({ where: { franchiseId: id }, orderBy: { createdAt: 'desc' }, take: 5 }),
      prisma.franchiseWalletTxn.findMany({ where: { franchiseId: id }, orderBy: { createdAt: 'desc' }, take: 5 }),
    ]);
    return {
      counts: { total_referrals: totalReferrals, total_patients: totalPatients, total_doctors: totalDoctors },
      tot_balance: Number(f.balance) || 0,
      recent_referrals: recentReferrals.map(referralRow),
      recent_wallet: recentWallet.map(walletRow),
    };
  },

  async referralList(id: string) {
    const rows = await prisma.franchiseReferral.findMany({ where: { franchiseId: id }, orderBy: { createdAt: 'desc' } });
    return rows.map(referralRow);
  },

  async walletList(id: string) {
    const f = await this.getById(id);
    const rows = await prisma.franchiseWalletTxn.findMany({ where: { franchiseId: id }, orderBy: { createdAt: 'desc' } });
    return { wallet_list: rows.map(walletRow), tot_balance: Number(f.balance) || 0 };
  },

  async payoutRequest(id: string, amount: number, note?: string) {
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) throw new BadRequestError('Enter a valid payout amount.');
    if (Math.round(amt * 100) !== amt * 100) throw new BadRequestError('Enter the amount in rupees and paise.');
    const f = await this.getById(id);
    if (!payoutOf(f.documents)) throw new BadRequestError('Add your bank or UPI details in your profile before requesting a payout.');

    return prisma.$transaction(async (tx) => {
      // Taken only if the balance covers it, so two requests at once cannot overdraw.
      const taken = await tx.franchise.updateMany({ where: { id, balance: { gte: amt } }, data: { balance: { decrement: amt } } });
      if (taken.count === 0) throw new BadRequestError('Payout amount exceeds your available balance.');
      const req = await tx.franchisePayoutRequest.create({ data: { franchiseId: id, amount: amt, note: note || null, status: 'PENDING' } });
      // The wallet row shares the request's id, so a review can find it.
      await tx.franchiseWalletTxn.create({
        data: { id: req.id, franchiseId: id, amount: amt, amountType: 4, status: 'PENDING', sourceType: 'payout', note: note || 'Payout request' },
      });
      return req;
    });
  },

  async listByKind(id: string, kind: 'PATIENT' | 'DOCTOR' | 'BOOKING') {
    const rows = await prisma.franchiseReferral.findMany({
      where: { franchiseId: id, kind }, orderBy: { createdAt: 'desc' },
    });
    return rows.map(personRow);
  },

  async addReferral(
    id: string,
    kind: 'PATIENT' | 'DOCTOR',
    payload: { name: string; email?: string; phone?: string; zone_id?: string },
  ) {
    const name = (payload.name || '').trim();
    if (!name) throw new BadRequestError('Name is required.');
    const email = (payload.email || '').trim().toLowerCase();
    const phone = (payload.phone || '').replace(/\s+/g, '');
    if (!email && !phone) throw new BadRequestError('Phone or email is required.');
    const f = await this.getById(id);
    // One commission per person: the same patient or doctor cannot be referred twice.
    const seen = await prisma.franchiseReferral.findFirst({
      where: { kind, status: { not: 'REJECTED' }, OR: [...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])] },
      select: { id: true },
    });
    if (seen) throw new ConflictError(`This ${kind.toLowerCase()} has already been referred.`);

    // Commission is credited when an admin approves the referral.
    return prisma.franchiseReferral.create({
      data: {
        franchiseId: id,
        kind,
        name,
        email: email || null,
        phone: phone || null,
        zoneId: payload.zone_id || f.zoneId || null,
        status: 'PENDING',
        sourceType: kind.toLowerCase(),
        referralCode: f.referralCode,
        customerName: kind === 'PATIENT' ? name : null,
        doctorName: kind === 'DOCTOR' ? name : null,
      },
    });
  },

  // ── Admin review ───────────────────────────────────────────────────────────

  async adminFranchises(query: any) {
    const { page, limit, skip, take } = pageOf(query);
    const where = query.status ? { status: query.status } : {};
    const [rows, total] = await Promise.all([
      prisma.franchise.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take, include: { _count: { select: { referrals: true } } } }),
      prisma.franchise.count({ where }),
    ]);
    const items = rows.map(({ passwordHash, _count, ...f }) => ({ ...f, balance: Number(f.balance) || 0, referrals: _count.referrals }));
    return { items, total, page, limit };
  },

  async adminSetStatus(id: string, status: typeof FRANCHISE_STATUSES[number]) {
    await this.getById(id);
    const { passwordHash, ...f } = await prisma.franchise.update({ where: { id }, data: { status } });
    return { ...f, balance: Number(f.balance) || 0 };
  },

  async adminReferrals(query: any) {
    const { page, limit, skip, take } = pageOf(query);
    const where = query.status ? { status: query.status } : {};
    const [rows, total] = await Promise.all([
      prisma.franchiseReferral.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take, include: { franchise: { select: { name: true, referralCode: true, status: true } } } }),
      prisma.franchiseReferral.count({ where }),
    ]);
    const items = rows.map((r) => ({ ...r, commission: REFERRAL_COMMISSION[r.kind as 'PATIENT' | 'DOCTOR'] ?? 0 }));
    return { items, total, page, limit };
  },

  async adminPayouts(query: any) {
    const { page, limit, skip, take } = pageOf(query);
    const where = query.status ? { status: query.status } : {};
    const [rows, total] = await Promise.all([
      prisma.franchisePayoutRequest.findMany({
        where, orderBy: { createdAt: 'desc' }, skip, take,
        include: { franchise: { select: { name: true, phone: true, email: true, referralCode: true, balance: true, documents: true } } },
      }),
      prisma.franchisePayoutRequest.count({ where }),
    ]);
    const items = rows.map(({ franchise: { documents, ...fr }, ...r }) => ({
      ...r, amount: Number(r.amount), franchise: { ...fr, balance: Number(fr.balance) || 0 }, payTo: payoutOf(documents),
    }));
    return { items, total, page, limit };
  },

  /**
   * Paid: the money was sent outside the app (bank transfer or UPI); the reference is kept.
   * Rejected: the amount goes back to the franchise's balance. Each request is reviewed once.
   */
  async adminReviewPayout(id: string, paid: boolean, reference?: string) {
    const ref = (reference || '').trim().slice(0, 120);
    if (paid && !ref) throw new BadRequestError('Enter the transfer reference (UTR or UPI transaction ID).');
    return prisma.$transaction(async (tx) => {
      const r = await tx.franchisePayoutRequest.findUnique({ where: { id } });
      if (!r) throw new NotFoundError('Payout request not found.');
      const claimed = await tx.franchisePayoutRequest.updateMany({ where: { id, status: 'PENDING' }, data: { status: paid ? 'PAID' : 'REJECTED' } });
      if (claimed.count === 0) throw new ConflictError('This payout has already been reviewed.');
      // Requests made before rows shared an id: use the oldest matching pending row.
      const row = (await tx.franchiseWalletTxn.findUnique({ where: { id } }))
        || (await tx.franchiseWalletTxn.findFirst({ where: { franchiseId: r.franchiseId, amountType: 4, status: 'PENDING', amount: r.amount }, orderBy: { createdAt: 'asc' } }));
      const note = paid ? `Payout sent — ref ${ref}` : `Payout declined${ref ? ` — ${ref}` : ''}. Amount returned to your balance.`;
      if (row) await tx.franchiseWalletTxn.update({ where: { id: row.id }, data: { status: paid ? 'SUCCESS' : 'REJECTED', note } });
      if (!paid) await tx.franchise.update({ where: { id: r.franchiseId }, data: { balance: { increment: r.amount } } });
      return tx.franchisePayoutRequest.findUnique({ where: { id } });
    });
  },

  /** Approve credits the commission; reject pays nothing. Each referral is reviewed once. */
  async adminReviewReferral(id: string, approve: boolean) {
    return prisma.$transaction(async (tx) => {
      const r = await tx.franchiseReferral.findUnique({ where: { id } });
      if (!r) throw new NotFoundError('Referral not found.');
      const claimed = await tx.franchiseReferral.updateMany({ where: { id, status: 'PENDING' }, data: { status: approve ? 'ACTIVE' : 'REJECTED' } });
      if (claimed.count === 0) throw new ConflictError('This referral has already been reviewed.');
      const commission = REFERRAL_COMMISSION[r.kind as 'PATIENT' | 'DOCTOR'] ?? 0;
      if (approve && commission > 0) {
        await tx.franchiseWalletTxn.create({
          data: { franchiseId: r.franchiseId, amount: commission, amountType: 1, status: 'SUCCESS', sourceType: r.kind.toLowerCase(), note: `Onboarding commission — ${r.name}` },
        });
        await tx.franchise.update({ where: { id: r.franchiseId }, data: { balance: { increment: commission } } });
      }
      return tx.franchiseReferral.findUnique({ where: { id } });
    });
  },
};
