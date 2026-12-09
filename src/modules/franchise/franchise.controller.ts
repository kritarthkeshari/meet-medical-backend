import { Request, Response } from 'express';
import { FranchiseService } from './franchise.service';
import { FranchiseRequest } from './franchise.middleware';

// The franchise portal frontend reads a legacy `{ Result: true, ... }` envelope
// and treats any non-Result response as a handled failure. So business errors
// are returned as 200 `{ Result: false, message }` rather than thrown as 4xx,
// which keeps the client's simple `if (res.Result)` checks working.
const fail = (res: Response, err: any): void => {
  res.status(200).json({ Result: false, message: err?.message || 'Request failed. Please try again.' });
};

export const FranchiseController = {
  // ── Public ────────────────────────────────────────────────────────────────
  async apply(req: Request, res: Response): Promise<void> {
    try {
      const f = await FranchiseService.apply(req.body || {});
      res.status(200).json({ Result: true, franchise_id: f.id, message: 'Application received. Our team will review it and contact you.' });
    } catch (e) { fail(res, e); }
  },

  async login(req: Request, res: Response): Promise<void> {
    try {
      const body = req.body || {};
      const emailOrPhone = body.email || body.phone || body.emailOrPhone || body.login || '';
      const { franchise, token } = await FranchiseService.login(emailOrPhone, body.password);
      res.status(200).json({ Result: true, token, franchise: { ...FranchiseService.toPublicFranchise(franchise), token } });
    } catch (e) { fail(res, e); }
  },

  async applicationStatus(req: Request, res: Response): Promise<void> {
    try {
      const body = req.body || {};
      const data = await FranchiseService.applicationStatus(body.email || body.phone || body.emailOrPhone || '');
      res.status(200).json({ Result: true, ...data });
    } catch (e) { fail(res, e); }
  },

  // ── Protected (franchiseAuth sets req.franchiseId) ──────────────────────────
  async dashboard(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      const data = await FranchiseService.dashboard(req.franchiseId!);
      res.status(200).json({ Result: true, ...data });
    } catch (e) { fail(res, e); }
  },

  async profile(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      const f = await FranchiseService.getById(req.franchiseId!);
      res.status(200).json({ Result: true, franchise: FranchiseService.toPublicFranchise(f) });
    } catch (e) { fail(res, e); }
  },

  async editProfile(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      const f = await FranchiseService.editProfile(req.franchiseId!, req.body || {});
      res.status(200).json({ Result: true, franchise: FranchiseService.toPublicFranchise(f), message: 'Profile updated.' });
    } catch (e) { fail(res, e); }
  },

  async referralList(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      const referral_list = await FranchiseService.referralList(req.franchiseId!);
      res.status(200).json({ Result: true, referral_list });
    } catch (e) { fail(res, e); }
  },

  async walletList(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      const data = await FranchiseService.walletList(req.franchiseId!);
      res.status(200).json({ Result: true, ...data });
    } catch (e) { fail(res, e); }
  },

  async payoutRequest(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      await FranchiseService.payoutRequest(req.franchiseId!, Number(req.body?.amount), req.body?.note);
      res.status(200).json({ Result: true, message: 'Payout request submitted.' });
    } catch (e) { fail(res, e); }
  },

  async doctorList(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      const doctor_list = await FranchiseService.listByKind(req.franchiseId!, 'DOCTOR');
      res.status(200).json({ Result: true, doctor_list });
    } catch (e) { fail(res, e); }
  },

  async patientList(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      const patient_list = await FranchiseService.listByKind(req.franchiseId!, 'PATIENT');
      res.status(200).json({ Result: true, patient_list });
    } catch (e) { fail(res, e); }
  },

  async bookingList(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      const booking_list = await FranchiseService.listByKind(req.franchiseId!, 'BOOKING');
      res.status(200).json({ Result: true, booking_list });
    } catch (e) { fail(res, e); }
  },

  async addPatient(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      await FranchiseService.addReferral(req.franchiseId!, 'PATIENT', req.body || {});
      res.status(200).json({ Result: true, message: 'Patient added. The commission is credited once our team approves it.' });
    } catch (e) { fail(res, e); }
  },

  async addDoctor(req: FranchiseRequest, res: Response): Promise<void> {
    try {
      await FranchiseService.addReferral(req.franchiseId!, 'DOCTOR', req.body || {});
      res.status(200).json({ Result: true, message: 'Doctor added. The commission is credited once our team approves it.' });
    } catch (e) { fail(res, e); }
  },
};
