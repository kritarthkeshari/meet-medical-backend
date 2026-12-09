import { Router } from 'express';
import { Role } from '@prisma/client';
import { TicketsController } from './tickets.controller';
import { TicketAdminController } from './ticket-admin.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import {
  listAllTicketsSchema,
  ticketIdParamSchema,
  updateTicketSchema,
  adminCreateTicketSchema,
  agentReplySchema,
  changeStatusSchema,
  assignTicketSchema,
  updateTicketFieldsSchema,
  escalateTicketSchema,
  addAttachmentSchema,
  overviewSchema,
  exportSchema,
  createCategorySchema,
  updateCategorySchema,
  deleteCategorySchema,
  createSubCategorySchema,
  updateSubCategorySchema,
  upsertSlaPolicySchema,
  autoAssignRuleSchema,
  updateAutoAssignRuleSchema,
  escalationRuleSchema,
  updateEscalationRuleSchema,
  updateNotificationSettingSchema,
  updateDeskSettingsSchema,
  cannedResponseSchema,
  updateCannedResponseSchema,
  createAgentSchema,
  updateAgentSchema,
  agentUserIdParamSchema,
  setPresenceSchema,
} from './tickets.schema';

const router = Router();

/**
 * The support desk API, mounted at `/api/v1/support`.
 *
 * Two tiers of access:
 *  - `deskAccess` — admins *and* support agents. Working the queue.
 *  - `adminOnly`  — admins. Configuring the desk and managing agents.
 *
 * Per-ticket ownership is enforced a second time inside the service
 * (`assertCanAccess`): an agent may open anything unassigned or their own, and
 * nothing that belongs to a colleague.
 */
const deskAccess = [authenticate, restrictTo(Role.ADMIN, Role.SUPPORT_AGENT)];
const adminOnly = [authenticate, restrictTo(Role.ADMIN)];

// ── Dashboards ───────────────────────────────────────────────────────────────

router.get('/overview', ...adminOnly, validate(overviewSchema), TicketAdminController.overview);
router.get('/dashboard', ...deskAccess, TicketAdminController.agentDashboard);
router.get('/agents/performance', ...adminOnly, TicketAdminController.agentPerformance);
router.get('/export', ...adminOnly, validate(exportSchema), TicketAdminController.exportCsv);

// ── Queue ────────────────────────────────────────────────────────────────────

router.get('/tickets', ...deskAccess, validate(listAllTicketsSchema), TicketsController.listAll);
router.post('/tickets', ...deskAccess, validate(adminCreateTicketSchema), TicketsController.createOnBehalf);
router.get('/tickets/:id', ...deskAccess, validate(ticketIdParamSchema), TicketsController.getById);

// Legacy shape (status + single reply), still used by the older admin panel.
router.patch('/tickets/:id', ...deskAccess, validate(updateTicketSchema), TicketsController.update);

router.patch('/tickets/:id/fields', ...deskAccess, validate(updateTicketFieldsSchema), TicketsController.updateFields);
router.post('/tickets/:id/messages', ...deskAccess, validate(agentReplySchema), TicketsController.reply);
router.post('/tickets/:id/status', ...deskAccess, validate(changeStatusSchema), TicketsController.changeStatus);
// Dispatching work is an admin's job: agents only ever see what has been
// assigned to them, so there is no unassigned queue for them to claim from.
router.post('/tickets/:id/assign', ...adminOnly, validate(assignTicketSchema), TicketsController.assign);
router.post('/tickets/:id/escalate', ...deskAccess, validate(escalateTicketSchema), TicketsController.escalate);
router.post('/tickets/:id/attachments', ...deskAccess, validate(addAttachmentSchema), TicketsController.addAttachment);

// Customer type-ahead for raising a ticket on someone's behalf.
router.get('/customers', ...deskAccess, TicketAdminController.searchCustomers);

// ── Agents ───────────────────────────────────────────────────────────────────

// An agent's own desk profile and presence toggle.
router.get('/agents/me', ...deskAccess, TicketAdminController.me);
router.post('/agents/me/presence', ...deskAccess, validate(setPresenceSchema), TicketAdminController.setPresence);
// Who a ticket can be assigned to, with current load. Admin-only: an agent
// cannot assign, so this would only leak the roster and everyone's workload.
router.get('/agents/assignable', ...adminOnly, TicketAdminController.listAssignableAgents);

router.get('/agents', ...adminOnly, TicketAdminController.listAgents);
router.post('/agents', ...adminOnly, validate(createAgentSchema), TicketAdminController.createAgent);
router.get('/agents/:userId/activity', ...adminOnly, validate(agentUserIdParamSchema), TicketAdminController.agentActivity);
router.patch('/agents/:userId', ...adminOnly, validate(updateAgentSchema), TicketAdminController.updateAgent);
router.delete('/agents/:userId', ...adminOnly, validate(agentUserIdParamSchema), TicketAdminController.deleteAgent);

// ── Canned responses (agents read, admins curate) ────────────────────────────

router.get('/canned-responses', ...deskAccess, TicketAdminController.listCannedResponses);
router.post('/canned-responses', ...adminOnly, validate(cannedResponseSchema), TicketAdminController.createCannedResponse);
router.patch('/canned-responses/:id', ...adminOnly, validate(updateCannedResponseSchema), TicketAdminController.updateCannedResponse);
router.delete('/canned-responses/:id', ...adminOnly, validate(ticketIdParamSchema), TicketAdminController.deleteCannedResponse);

// ── Configuration ────────────────────────────────────────────────────────────

router.get('/config', ...deskAccess, TicketAdminController.getConfig);

router.get('/categories', ...deskAccess, TicketAdminController.listCategories);
router.post('/categories', ...adminOnly, validate(createCategorySchema), TicketAdminController.createCategory);
router.patch('/categories/:id', ...adminOnly, validate(updateCategorySchema), TicketAdminController.updateCategory);
router.delete('/categories/:id', ...adminOnly, validate(deleteCategorySchema), TicketAdminController.deleteCategory);
router.get('/categories/:id/sub-categories', ...deskAccess, validate(ticketIdParamSchema), TicketAdminController.listSubCategories);

router.post('/sub-categories', ...adminOnly, validate(createSubCategorySchema), TicketAdminController.createSubCategory);
router.patch('/sub-categories/:id', ...adminOnly, validate(updateSubCategorySchema), TicketAdminController.updateSubCategory);
router.delete('/sub-categories/:id', ...adminOnly, validate(ticketIdParamSchema), TicketAdminController.deleteSubCategory);

router.get('/sla-policies', ...deskAccess, TicketAdminController.listSlaPolicies);
router.put('/sla-policies/:priority', ...adminOnly, validate(upsertSlaPolicySchema), TicketAdminController.upsertSlaPolicy);

router.get('/auto-assign-rules', ...adminOnly, TicketAdminController.listAutoAssignRules);
router.post('/auto-assign-rules', ...adminOnly, validate(autoAssignRuleSchema), TicketAdminController.createAutoAssignRule);
router.patch('/auto-assign-rules/:id', ...adminOnly, validate(updateAutoAssignRuleSchema), TicketAdminController.updateAutoAssignRule);
router.delete('/auto-assign-rules/:id', ...adminOnly, validate(ticketIdParamSchema), TicketAdminController.deleteAutoAssignRule);

router.get('/escalation-rules', ...adminOnly, TicketAdminController.listEscalationRules);
router.post('/escalation-rules', ...adminOnly, validate(escalationRuleSchema), TicketAdminController.createEscalationRule);
router.patch('/escalation-rules/:id', ...adminOnly, validate(updateEscalationRuleSchema), TicketAdminController.updateEscalationRule);
router.delete('/escalation-rules/:id', ...adminOnly, validate(ticketIdParamSchema), TicketAdminController.deleteEscalationRule);

router.get('/notification-settings', ...adminOnly, TicketAdminController.listNotificationSettings);
router.patch('/notification-settings/:event', ...adminOnly, validate(updateNotificationSettingSchema), TicketAdminController.updateNotificationSetting);

router.get('/settings', ...deskAccess, TicketAdminController.getDeskSettings);
router.patch('/settings', ...adminOnly, validate(updateDeskSettingsSchema), TicketAdminController.updateDeskSettings);

export default router;
