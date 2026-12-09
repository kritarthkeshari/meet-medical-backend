import { Request, Response, NextFunction } from 'express';
import { TicketConfigService } from './ticket-config.service';
import { TicketStatsService } from './ticket-stats.service';
import { TicketAssignmentService } from './ticket-assignment.service';
import { SupportAgentService, searchCustomers } from './support-agent.service';
import { TicketSlaService } from './ticket-sla.service';
import { TicketStatus, TicketPriority } from '@prisma/client';
import { NotFoundError } from '../../utils/errors';

function parseDate(value?: string): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Quotes a CSV field only when it needs it, and escapes embedded quotes. */
function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Everything behind the back-office settings and reporting screens. Kept apart
 * from TicketsController so the customer-facing surface stays small and
 * obviously scoped to one user's own tickets.
 */
export class TicketAdminController {
  // ── Dashboards ─────────────────────────────────────────────────────────────

  static async overview(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { from, to } = req.query as Record<string, string | undefined>;
      const [stats, recent] = await Promise.all([
        TicketStatsService.getOverview({ from: parseDate(from), to: parseDate(to) }),
        TicketStatsService.getRecentTickets(5),
      ]);
      res.status(200).json({ status: 'success', data: { ...stats, recent } });
    } catch (error) {
      next(error);
    }
  }

  static async agentDashboard(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      // An admin can inspect any agent's board; an agent only ever sees theirs.
      const target =
        req.user!.role === 'ADMIN' && typeof req.query.agentUserId === 'string'
          ? req.query.agentUserId
          : req.user!.id;
      const data = await TicketStatsService.getAgentDashboard(target);
      res.status(200).json({ status: 'success', data });
    } catch (error) {
      next(error);
    }
  }

  /** One agent's profile, performance and recent activity — admin only. */
  static async agentActivity(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const limit = Number(req.query.limit);
      const data = await TicketStatsService.getAgentActivity(req.params.userId, {
        activityLimit: Number.isFinite(limit) ? limit : undefined,
      });
      if (!data) throw new NotFoundError('Support agent not found');
      res.status(200).json({ status: 'success', data });
    } catch (error) {
      next(error);
    }
  }

  static async agentPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { from, to } = req.query as Record<string, string | undefined>;
      const data = await TicketStatsService.getAgentPerformance({
        from: parseDate(from),
        to: parseDate(to),
      });
      res.status(200).json({ status: 'success', data: { agents: data } });
    } catch (error) {
      next(error);
    }
  }

  static async exportCsv(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const q = req.query as Record<string, string | undefined>;
      const rows = await TicketStatsService.getExportRows({
        from: parseDate(q.from),
        to: parseDate(q.to),
        status: q.status as TicketStatus | undefined,
        priority: q.priority as TicketPriority | undefined,
        categoryId: q.categoryId,
      });

      if (rows.length === 0) {
        res.status(200).json({ status: 'success', data: { rows: [] } });
        return;
      }

      const headers = Object.keys(rows[0]);
      const csv = [
        headers.join(','),
        ...rows.map((row) => headers.map((h) => csvCell((row as any)[h])).join(',')),
      ].join('\n');

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="tickets-${new Date().toISOString().slice(0, 10)}.csv"`
      );
      res.status(200).send(csv);
    } catch (error) {
      next(error);
    }
  }

  // ── Configuration ──────────────────────────────────────────────────────────

  static async getConfig(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await TicketConfigService.getFullConfig();
      res.status(200).json({ status: 'success', data });
    } catch (error) {
      next(error);
    }
  }

  static async listCategories(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const categories = await TicketConfigService.listCategories({
        activeOnly: req.query.activeOnly === 'true',
      });
      res.status(200).json({ status: 'success', data: { categories } });
    } catch (error) {
      next(error);
    }
  }

  static async createCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const category = await TicketConfigService.createCategory(req.body);
      res.status(201).json({ status: 'success', message: 'Category created', data: { category } });
    } catch (error) {
      next(error);
    }
  }

  static async updateCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const category = await TicketConfigService.updateCategory(req.params.id, req.body);
      res.status(200).json({ status: 'success', message: 'Category updated', data: { category } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await TicketConfigService.deleteCategory(req.params.id, {
        force: req.query.force === 'true',
      });
      res.status(200).json({ status: 'success', message: 'Category deleted', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async listSubCategories(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const subCategories = await TicketConfigService.listSubCategories(req.params.id, {
        activeOnly: req.query.activeOnly === 'true',
      });
      res.status(200).json({ status: 'success', data: { subCategories } });
    } catch (error) {
      next(error);
    }
  }

  static async createSubCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const subCategory = await TicketConfigService.createSubCategory(req.body);
      res
        .status(201)
        .json({ status: 'success', message: 'Sub-category created', data: { subCategory } });
    } catch (error) {
      next(error);
    }
  }

  static async updateSubCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const subCategory = await TicketConfigService.updateSubCategory(req.params.id, req.body);
      res
        .status(200)
        .json({ status: 'success', message: 'Sub-category updated', data: { subCategory } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteSubCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await TicketConfigService.deleteSubCategory(req.params.id);
      res.status(200).json({ status: 'success', message: 'Sub-category deleted', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async listSlaPolicies(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const policies = await TicketConfigService.listSlaPolicies();
      res.status(200).json({ status: 'success', data: { policies } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Changing an SLA moves every live ticket's deadline with it — leaving old
   * tickets on the old clock would make the queue's "due soon" column lie.
   */
  static async upsertSlaPolicy(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const priority = req.params.priority as TicketPriority;
      const policy = await TicketConfigService.upsertSlaPolicy(priority, req.body);
      await TicketAdminController.recomputeOpenTicketsFor(priority);
      res.status(200).json({ status: 'success', message: 'SLA updated', data: { policy } });
    } catch (error) {
      next(error);
    }
  }

  private static async recomputeOpenTicketsFor(priority: TicketPriority): Promise<void> {
    const prisma = (await import('../../utils/prisma')).default;
    const open = await prisma.supportTicket.findMany({
      where: { priority, status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_FOR_USER'] } },
      select: { id: true },
      take: 1000,
    });
    for (const t of open) await TicketSlaService.recompute(t.id);
  }

  static async listAutoAssignRules(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rules = await TicketConfigService.listAutoAssignRules();
      res.status(200).json({ status: 'success', data: { rules } });
    } catch (error) {
      next(error);
    }
  }

  static async createAutoAssignRule(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rule = await TicketConfigService.createAutoAssignRule(req.body);
      res.status(201).json({ status: 'success', message: 'Rule created', data: { rule } });
    } catch (error) {
      next(error);
    }
  }

  static async updateAutoAssignRule(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rule = await TicketConfigService.updateAutoAssignRule(req.params.id, req.body);
      res.status(200).json({ status: 'success', message: 'Rule updated', data: { rule } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteAutoAssignRule(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await TicketConfigService.deleteAutoAssignRule(req.params.id);
      res.status(200).json({ status: 'success', message: 'Rule deleted', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async listEscalationRules(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rules = await TicketConfigService.listEscalationRules();
      res.status(200).json({ status: 'success', data: { rules } });
    } catch (error) {
      next(error);
    }
  }

  static async createEscalationRule(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rule = await TicketConfigService.createEscalationRule(req.body);
      res.status(201).json({ status: 'success', message: 'Rule created', data: { rule } });
    } catch (error) {
      next(error);
    }
  }

  static async updateEscalationRule(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rule = await TicketConfigService.updateEscalationRule(req.params.id, req.body);
      res.status(200).json({ status: 'success', message: 'Rule updated', data: { rule } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteEscalationRule(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await TicketConfigService.deleteEscalationRule(req.params.id);
      res.status(200).json({ status: 'success', message: 'Rule deleted', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async listNotificationSettings(
    _req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const settings = await TicketConfigService.listNotificationSettings();
      res.status(200).json({ status: 'success', data: { settings } });
    } catch (error) {
      next(error);
    }
  }

  static async updateNotificationSetting(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const setting = await TicketConfigService.updateNotificationSetting(
        req.params.event as any,
        req.body
      );
      res.status(200).json({ status: 'success', message: 'Saved', data: { setting } });
    } catch (error) {
      next(error);
    }
  }

  static async getDeskSettings(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const settings = await TicketConfigService.getDeskSettings();
      res.status(200).json({ status: 'success', data: { settings } });
    } catch (error) {
      next(error);
    }
  }

  static async updateDeskSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const settings = await TicketConfigService.updateDeskSettings(req.body);
      res.status(200).json({ status: 'success', message: 'Settings saved', data: { settings } });
    } catch (error) {
      next(error);
    }
  }

  // ── Canned responses ───────────────────────────────────────────────────────

  static async listCannedResponses(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const responses = await TicketConfigService.listCannedResponses({
        activeOnly: req.query.activeOnly === 'true',
        categoryId: typeof req.query.categoryId === 'string' ? req.query.categoryId : undefined,
      });
      res.status(200).json({ status: 'success', data: { responses } });
    } catch (error) {
      next(error);
    }
  }

  static async createCannedResponse(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const response = await TicketConfigService.createCannedResponse(req.body);
      res.status(201).json({ status: 'success', message: 'Saved', data: { response } });
    } catch (error) {
      next(error);
    }
  }

  static async updateCannedResponse(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const response = await TicketConfigService.updateCannedResponse(req.params.id, req.body);
      res.status(200).json({ status: 'success', message: 'Saved', data: { response } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteCannedResponse(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await TicketConfigService.deleteCannedResponse(req.params.id);
      res.status(200).json({ status: 'success', message: 'Deleted', data: result });
    } catch (error) {
      next(error);
    }
  }

  // ── Support agents ─────────────────────────────────────────────────────────

  static async listAgents(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const agents = await SupportAgentService.list({
        includeInactive: req.query.includeInactive === 'true',
      });
      res.status(200).json({ status: 'success', data: { agents } });
    } catch (error) {
      next(error);
    }
  }

  /** The lean list the assign picker needs: who is free, and how loaded. */
  static async listAssignableAgents(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const agents = await TicketAssignmentService.listAgents({
        categoryId: typeof req.query.categoryId === 'string' ? req.query.categoryId : undefined,
      });
      res.status(200).json({ status: 'success', data: { agents } });
    } catch (error) {
      next(error);
    }
  }

  static async createAgent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const agent = await SupportAgentService.create(req.body);
      res.status(201).json({ status: 'success', message: 'Support agent added', data: { agent } });
    } catch (error) {
      next(error);
    }
  }

  static async updateAgent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const agent = await SupportAgentService.update(req.params.userId, req.body);
      res.status(200).json({ status: 'success', message: 'Agent updated', data: { agent } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteAgent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await SupportAgentService.remove(req.params.userId);
      res.status(200).json({ status: 'success', message: 'Agent removed', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async setPresence(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await SupportAgentService.setPresence(req.user!.id, req.body.isOnline);
      res.status(200).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }

  /** Type-ahead for the "raise a ticket on their behalf" customer picker. */
  static async searchCustomers(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const q = typeof req.query.search === 'string' ? req.query.search : '';
      const customers = await searchCustomers(q);
      res.status(200).json({ status: 'success', data: { customers } });
    } catch (error) {
      next(error);
    }
  }

  static async me(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const profile = await SupportAgentService.getByUserId(req.user!.id);
      res.status(200).json({ status: 'success', data: { profile } });
    } catch (error) {
      next(error);
    }
  }
}

export default TicketAdminController;
