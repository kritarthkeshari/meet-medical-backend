import { Router } from 'express';
import { CrmController } from './crm.controller';
import * as LeadsController from './leads.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { createLeadSchema, updateLeadSchema, getLeadsQuerySchema } from './crm.schema';
import {
  assignLeadsSchema,
  checkoutIntentSchema,
  dashboardSchema,
  leadIdSchema,
  leadSettingsSchema,
  listLeadsSchema,
  logActivitySchema,
  serviceViewSchema,
  updateLeadDeskSchema,
} from './leads.schema';
import { Role } from '@prisma/client';

const router = Router();

router.use(authenticate);

const desk = restrictTo(Role.ADMIN, Role.SUPPORT_AGENT);
const adminOnly = restrictTo(Role.ADMIN);

// ── App: booking-flow progress, the source of abandoned-checkout leads ──────
router.post('/checkout-intents', restrictTo(Role.PATIENT), validate(checkoutIntentSchema), LeadsController.checkoutIntent);
// A service detail page was opened: raises or bumps a lead at once, no dwell.
router.post('/service-views', restrictTo(Role.PATIENT), validate(serviceViewSchema), LeadsController.serviceView);

// ── Lead desk (admins and support agents) ───────────────────────────────────
// Registered before the legacy '/:id' routes below, which would otherwise
// swallow '/leads'.
router.get('/leads', desk, validate(listLeadsSchema), LeadsController.list);
router.get('/leads/export', desk, validate(listLeadsSchema), LeadsController.exportCsv);
router.get('/leads/dashboard', adminOnly, validate(dashboardSchema), LeadsController.dashboard);
// Lifetime total and the last-24-hours count, for the sidebar badge and overview.
router.get('/leads/counts', desk, LeadsController.counts);
router.get('/leads/assignees', desk, LeadsController.assignees);
router.get('/leads/settings', desk, LeadsController.getSettings);
router.patch('/leads/settings', adminOnly, validate(leadSettingsSchema), LeadsController.updateSettings);
router.post('/leads/run-capture', adminOnly, LeadsController.runCapture);
router.post('/leads/assign', adminOnly, validate(assignLeadsSchema), LeadsController.assign);
router.get('/leads/:id', desk, validate(leadIdSchema), LeadsController.detail);
router.patch('/leads/:id', desk, validate(updateLeadDeskSchema), LeadsController.update);
router.post('/leads/:id/activities', desk, validate(logActivitySchema), LeadsController.logActivity);
router.post('/leads/:id/claim', desk, validate(leadIdSchema), LeadsController.claim);

// ── Original CRM endpoints (admin only, unchanged) ──────────────────────────

// Pipeline stats dashboard
router.get('/stats', adminOnly, CrmController.getLeadStats);

// Create a new lead
router.post(
  '/',
  adminOnly,
  validate(createLeadSchema),
  CrmController.createLead
);

// List leads with optional filters & pagination
router.get(
  '/',
  adminOnly,
  validate(getLeadsQuerySchema),
  CrmController.getLeads
);

// Get single lead
router.get('/:id', adminOnly, CrmController.getLeadById);

// Update a lead
router.patch(
  '/:id',
  adminOnly,
  validate(updateLeadSchema),
  CrmController.updateLead
);

// Delete a lead
router.delete('/:id', adminOnly, CrmController.deleteLead);

export default router;
