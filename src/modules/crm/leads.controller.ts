import { Request, Response } from 'express';
import { Role } from '@prisma/client';
import * as leads from './leads.service';
import { getLeadSettings, onServiceViewed, recordCheckoutProgress } from './lead-capture.service';

const viewer = (req: Request): leads.Viewer => ({ id: req.user!.id, role: req.user!.role as Role });

const ok = (res: Response, data: unknown, status = 200) => res.status(status).json({ status: 'success', data });

export async function list(req: Request, res: Response) {
  ok(res, await leads.listLeads(viewer(req), req.query as leads.LeadFilters));
}

export async function detail(req: Request, res: Response) {
  ok(res, await leads.getLead(viewer(req), req.params.id));
}

export async function update(req: Request, res: Response) {
  ok(res, await leads.updateLead(viewer(req), req.params.id, req.body));
}

export async function logActivity(req: Request, res: Response) {
  ok(res, await leads.logActivity(viewer(req), req.params.id, req.body), 201);
}

export async function claim(req: Request, res: Response) {
  ok(res, await leads.claimLead(viewer(req), req.params.id));
}

export async function assign(req: Request, res: Response) {
  ok(res, await leads.assignLeads(viewer(req), req.body.ids, req.body.userId));
}

export async function assignees(_req: Request, res: Response) {
  ok(res, await leads.listAssignees());
}

export async function counts(req: Request, res: Response) {
  ok(res, await leads.leadCounts(viewer(req)));
}

export async function dashboard(req: Request, res: Response) {
  ok(res, await leads.dashboard(Number((req.query as { days?: number }).days ?? 30)));
}

export async function getSettings(_req: Request, res: Response) {
  ok(res, { settings: await getLeadSettings(), lostReasons: leads.LOST_REASONS });
}

export async function updateSettings(req: Request, res: Response) {
  ok(res, { settings: await leads.updateSettings(req.body), lostReasons: leads.LOST_REASONS });
}

export async function runCapture(_req: Request, res: Response) {
  ok(res, await leads.runCaptureNow());
}

export async function exportCsv(req: Request, res: Response) {
  const csv = await leads.exportLeads(viewer(req), req.query as leads.LeadFilters);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="docnity-leads-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.status(200).send(csv);
}

/// The app reporting a booking-flow step. Answers 202 with no body worth
/// reading: the app never waits on this or shows anything from it.
export async function checkoutIntent(req: Request, res: Response) {
  const intent = await recordCheckoutProgress(req.user!.id, req.body);
  res.status(202).json({ status: 'success', data: { id: intent.id } });
}

/// The patient opened a service detail page. Answered at once; the lead is
/// raised or updated in the background and can never fail this request.
export function serviceView(req: Request, res: Response) {
  onServiceViewed(req.user?.id, req.user?.role, req.body);
  res.status(202).json({ status: 'success' });
}
