import { Request, Response, NextFunction } from 'express';
import { TicketsService } from './tickets.service';
import { TicketConfigService } from './ticket-config.service';
import {
  Role,
  TicketCategory,
  TicketStatus,
  TicketPriority,
  TicketType,
} from '@prisma/client';

/** `?from=2026-01-01` and full ISO strings both parse; junk becomes undefined. */
function parseDate(value?: string): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function parseIntOr(value: string | undefined, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export class TicketsController {
  // ── Customer ───────────────────────────────────────────────────────────────

  static async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ticket = await TicketsService.createTicket(req.user!.id, req.body);
      res
        .status(201)
        .json({ status: 'success', message: 'Ticket raised successfully', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  static async listMine(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { status, page, limit, search } = req.query as Record<string, string | undefined>;
      const result = await TicketsService.getMyTickets(req.user!.id, {
        status: status as TicketStatus | undefined,
        search,
        page: parseIntOr(page),
        limit: parseIntOr(limit),
      });
      res.status(200).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async getMine(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ticket = await TicketsService.getMyTicketById(req.user!.id, req.params.id);
      res.status(200).json({ status: 'success', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  static async postMessage(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const message = await TicketsService.postUserMessage(req.user!.id, req.params.id, req.body);
      res.status(201).json({ status: 'success', data: { message } });
    } catch (error) {
      next(error);
    }
  }

  static async markRead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await TicketsService.markReadByUser(req.user!.id, req.params.id);
      res.status(200).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async reopen(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ticket = await TicketsService.reopenTicket(
        req.user!.id,
        req.params.id,
        req.body.reason
      );
      res.status(200).json({ status: 'success', message: 'Ticket reopened', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  static async rate(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ticket = await TicketsService.rateTicket(req.user!.id, req.params.id, req.body);
      res.status(200).json({ status: 'success', message: 'Thanks for the feedback', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  static async closeMine(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ticket = await TicketsService.closeByUser(req.user!.id, req.params.id);
      res.status(200).json({ status: 'success', message: 'Ticket closed', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  static async addAttachment(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      // Owner-or-desk check; a customer may only attach to their own ticket.
      await TicketsService.assertCanAccess(req.user!.id, req.user!.role, req.params.id);
      const attachment = await TicketsService.addAttachment(req.user!.id, req.params.id, req.body);
      res.status(201).json({ status: 'success', data: { attachment } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * The category tree and the desk's public contact details — what the app's
   * "raise a ticket" form is built from. Active-only, so a category an admin
   * retires stops being offered immediately.
   */
  static async getPublicConfig(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const [categories, deskSettings] = await Promise.all([
        TicketConfigService.listCategories({ activeOnly: true }),
        TicketConfigService.getDeskSettings(),
      ]);
      res.status(200).json({
        status: 'success',
        data: {
          categories,
          support: {
            phone: deskSettings.supportPhone,
            email: deskSettings.supportEmail,
            askForRating: deskSettings.askForRating,
            reopenWindowDays: deskSettings.reopenWindowDays,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // ── Desk (admin + agent) ───────────────────────────────────────────────────

  /**
   * The desk queue.
   *
   * An agent sees only the tickets assigned to them — the scope is forced here
   * from the authenticated role, never taken from the query, so no combination
   * of parameters widens it. Admins see everything and may filter freely.
   */
  static async listAll(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const q = req.query as Record<string, string | undefined>;
      const isAgent = req.user!.role === Role.SUPPORT_AGENT;

      const result = await TicketsService.listAllTickets({
        status: q.status as TicketStatus | undefined,
        statuses: q.statuses
          ? (q.statuses.split(',').filter(Boolean) as TicketStatus[])
          : undefined,
        category: q.category as TicketCategory | undefined,
        categoryId: q.categoryId,
        subCategoryId: q.subCategoryId,
        priority: q.priority as TicketPriority | undefined,
        type: q.type as TicketType | undefined,
        assignedToUserId: isAgent ? req.user!.id : q.assignedToUserId,
        // An agent has no unassigned queue to browse; ignoring the flag
        // outright stops `?unassigned=true` from escaping the scope above.
        unassignedOnly: isAgent ? false : q.unassigned === 'true',
        slaBreachedOnly: q.slaBreached === 'true',
        userId: q.userId,
        search: q.search,
        from: parseDate(q.from),
        to: parseDate(q.to),
        sortBy: q.sortBy as any,
        sortDir: q.sortDir as any,
        page: parseIntOr(q.page),
        limit: parseIntOr(q.limit),
      });
      res.status(200).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }

  static async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await TicketsService.assertCanAccess(req.user!.id, req.user!.role, req.params.id);
      const ticket = await TicketsService.getTicketById(req.params.id);
      // Opening a ticket is reading it; the badge should clear here rather
      // than on a separate call the UI has to remember to make.
      await TicketsService.markReadByAgent(req.params.id);
      res.status(200).json({ status: 'success', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  /** Legacy: status and/or a single reply, kept for the existing panel. */
  static async update(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await TicketsService.assertCanAccess(req.user!.id, req.user!.role, req.params.id);
      const ticket = await TicketsService.updateTicket(req.params.id, req.body, req.user!.id);
      res.status(200).json({ status: 'success', message: 'Ticket updated', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  static async createOnBehalf(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { userId, assignToUserId, internalNote, ...data } = req.body;
      const ticket = await TicketsService.createTicket(userId ?? req.user!.id, data, {
        createdByUserId: req.user!.id,
        assignToUserId,
        internalNote,
      });
      res.status(201).json({ status: 'success', message: 'Ticket created', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  static async reply(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await TicketsService.assertCanAccess(req.user!.id, req.user!.role, req.params.id);
      const message = await TicketsService.postAgentMessage(req.user!.id, req.params.id, req.body);
      res.status(201).json({ status: 'success', data: { message } });
    } catch (error) {
      next(error);
    }
  }

  static async changeStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await TicketsService.assertCanAccess(req.user!.id, req.user!.role, req.params.id);
      const ticket = await TicketsService.changeStatus(
        req.user!.id,
        req.params.id,
        req.body.status,
        { note: req.body.note }
      );
      res.status(200).json({ status: 'success', message: 'Status updated', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  static async assign(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ticket = await TicketsService.assignTicket(
        req.user!.id,
        req.params.id,
        req.body.assigneeUserId,
        req.body.note
      );
      res.status(200).json({ status: 'success', message: 'Ticket assigned', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  static async updateFields(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await TicketsService.assertCanAccess(req.user!.id, req.user!.role, req.params.id);
      const ticket = await TicketsService.updateTicketFields(
        req.user!.id,
        req.params.id,
        req.body
      );
      res.status(200).json({ status: 'success', message: 'Ticket updated', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }

  static async escalate(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await TicketsService.assertCanAccess(req.user!.id, req.user!.role, req.params.id);
      const ticket = await TicketsService.escalateTicket(
        req.user!.id,
        req.params.id,
        req.body.target,
        req.body.note
      );
      res.status(200).json({ status: 'success', message: 'Ticket escalated', data: { ticket } });
    } catch (error) {
      next(error);
    }
  }
}

export default TicketsController;
