import prisma from '../../utils/prisma';
import {
  Prisma,
  TicketPriority,
  TicketNotificationEvent,
} from '@prisma/client';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import logger from '../../utils/logger';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_SLA_POLICIES,
  DEFAULT_ESCALATION_RULES,
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_CANNED_RESPONSES,
} from './tickets.constants';

/**
 * Everything the support desk lets an admin configure: the category tree, the
 * SLA clocks, auto-assignment, escalation, the notification matrix and the
 * desk-wide switches.
 *
 * Each getter seeds its table on first use (see tickets.constants). Seeding is
 * one-shot and idempotent: it only runs when the table is *empty*, so an admin
 * who deletes a default category does not find it back tomorrow.
 */
export class TicketConfigService {
  // ── Categories ─────────────────────────────────────────────────────────────

  /** Seeds the default taxonomy the first time anyone asks for categories. */
  private static async ensureCategoriesSeeded(): Promise<void> {
    const count = await prisma.ticketCategoryConfig.count();
    if (count > 0) return;

    logger.info('Seeding default ticket categories');
    for (const [index, cat] of DEFAULT_CATEGORIES.entries()) {
      await prisma.ticketCategoryConfig.create({
        data: {
          name: cat.name,
          description: cat.description,
          icon: cat.icon,
          color: cat.color,
          defaultPriority: cat.defaultPriority,
          legacyCategory: cat.legacyCategory,
          sortOrder: index,
          subCategories: {
            create: cat.subCategories.map((sub, subIndex) => ({
              name: sub.name,
              slaHours: sub.slaHours,
              sortOrder: subIndex,
            })),
          },
        },
      });
    }
  }

  /**
   * The category tree. `activeOnly` is what the customer app and the ticket
   * composer use — an admin deactivating a category must stop new tickets
   * being filed under it without hiding the ones already there.
   */
  static async listCategories(options: { activeOnly?: boolean } = {}) {
    await this.ensureCategoriesSeeded();

    const categories = await prisma.ticketCategoryConfig.findMany({
      where: options.activeOnly ? { isActive: true } : undefined,
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        subCategories: {
          where: options.activeOnly ? { isActive: true } : undefined,
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        },
        _count: { select: { tickets: true } },
      },
    });

    return categories.map((c) => ({
      ...c,
      subCategoryCount: c.subCategories.length,
      ticketCount: c._count.tickets,
    }));
  }

  static async getCategory(id: string) {
    const category = await prisma.ticketCategoryConfig.findUnique({
      where: { id },
      include: { subCategories: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] } },
    });
    if (!category) throw new NotFoundError('Category not found');
    return category;
  }

  static async createCategory(data: {
    name: string;
    description?: string;
    icon?: string;
    color?: string;
    defaultPriority?: TicketPriority;
    isActive?: boolean;
    sortOrder?: number;
  }) {
    await this.ensureCategoriesSeeded();
    const existing = await prisma.ticketCategoryConfig.findUnique({ where: { name: data.name } });
    if (existing) throw new BadRequestError('A category with that name already exists.');

    const max = await prisma.ticketCategoryConfig.aggregate({ _max: { sortOrder: true } });
    return prisma.ticketCategoryConfig.create({
      data: {
        ...data,
        sortOrder: data.sortOrder ?? (max._max.sortOrder ?? 0) + 1,
      },
      include: { subCategories: true },
    });
  }

  static async updateCategory(
    id: string,
    data: Partial<{
      name: string;
      description: string;
      icon: string;
      color: string;
      defaultPriority: TicketPriority;
      isActive: boolean;
      sortOrder: number;
    }>
  ) {
    await this.getCategory(id);
    if (data.name) {
      const clash = await prisma.ticketCategoryConfig.findFirst({
        where: { name: data.name, NOT: { id } },
      });
      if (clash) throw new BadRequestError('A category with that name already exists.');
    }
    return prisma.ticketCategoryConfig.update({
      where: { id },
      data,
      include: { subCategories: { orderBy: { sortOrder: 'asc' } } },
    });
  }

  /**
   * Deleting a category leaves its tickets standing — the FK is `SetNull` —
   * but a category with live tickets is almost always meant to be
   * deactivated, not deleted, so we say so rather than silently orphaning
   * them.
   */
  static async deleteCategory(id: string, options: { force?: boolean } = {}) {
    const category = await prisma.ticketCategoryConfig.findUnique({
      where: { id },
      include: { _count: { select: { tickets: true } } },
    });
    if (!category) throw new NotFoundError('Category not found');

    if (category._count.tickets > 0 && !options.force) {
      throw new BadRequestError(
        `${category._count.tickets} ticket(s) are filed under this category. Deactivate it instead, or confirm deletion to detach them.`
      );
    }

    await prisma.ticketCategoryConfig.delete({ where: { id } });
    return { id, deleted: true };
  }

  // ── Sub-categories ─────────────────────────────────────────────────────────

  static async listSubCategories(categoryId: string, options: { activeOnly?: boolean } = {}) {
    await this.getCategory(categoryId);
    return prisma.ticketSubCategory.findMany({
      where: { categoryId, ...(options.activeOnly && { isActive: true }) },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  }

  static async createSubCategory(data: {
    categoryId: string;
    name: string;
    slaHours?: number;
    isActive?: boolean;
    sortOrder?: number;
  }) {
    await this.getCategory(data.categoryId);
    const clash = await prisma.ticketSubCategory.findFirst({
      where: { categoryId: data.categoryId, name: data.name },
    });
    if (clash) throw new BadRequestError('That sub-category already exists in this category.');

    const max = await prisma.ticketSubCategory.aggregate({
      where: { categoryId: data.categoryId },
      _max: { sortOrder: true },
    });
    return prisma.ticketSubCategory.create({
      data: { ...data, sortOrder: data.sortOrder ?? (max._max.sortOrder ?? 0) + 1 },
    });
  }

  static async updateSubCategory(
    id: string,
    data: Partial<{ name: string; slaHours: number | null; isActive: boolean; sortOrder: number }>
  ) {
    const existing = await prisma.ticketSubCategory.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Sub-category not found');

    if (data.name) {
      const clash = await prisma.ticketSubCategory.findFirst({
        where: { categoryId: existing.categoryId, name: data.name, NOT: { id } },
      });
      if (clash) throw new BadRequestError('That sub-category already exists in this category.');
    }
    return prisma.ticketSubCategory.update({ where: { id }, data });
  }

  static async deleteSubCategory(id: string) {
    const existing = await prisma.ticketSubCategory.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Sub-category not found');
    await prisma.ticketSubCategory.delete({ where: { id } });
    return { id, deleted: true };
  }

  // ── SLA policies ───────────────────────────────────────────────────────────

  static async listSlaPolicies() {
    const count = await prisma.ticketSlaPolicy.count();
    if (count === 0) {
      logger.info('Seeding default ticket SLA policies');
      await prisma.ticketSlaPolicy.createMany({ data: DEFAULT_SLA_POLICIES });
    }
    const order: TicketPriority[] = ['URGENT', 'HIGH', 'MEDIUM', 'LOW'] as TicketPriority[];
    const policies = await prisma.ticketSlaPolicy.findMany();
    return policies.sort((a, b) => order.indexOf(a.priority) - order.indexOf(b.priority));
  }

  static async upsertSlaPolicy(
    priority: TicketPriority,
    data: { resolutionHours: number; firstResponseMinutes?: number; isActive?: boolean }
  ) {
    await this.listSlaPolicies();
    return prisma.ticketSlaPolicy.upsert({
      where: { priority },
      update: data,
      create: { priority, firstResponseMinutes: 60, ...data },
    });
  }

  // ── Auto-assignment rules ──────────────────────────────────────────────────

  static async listAutoAssignRules() {
    return prisma.ticketAutoAssignRule.findMany({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      include: { category: { select: { id: true, name: true } } },
    });
  }

  static async createAutoAssignRule(data: Prisma.TicketAutoAssignRuleUncheckedCreateInput) {
    if (data.strategy === 'SPECIFIC_AGENT' && !data.targetUserId) {
      throw new BadRequestError('Pick the agent this rule should assign to.');
    }
    const max = await prisma.ticketAutoAssignRule.aggregate({ _max: { sortOrder: true } });
    return prisma.ticketAutoAssignRule.create({
      data: { ...data, sortOrder: data.sortOrder ?? (max._max.sortOrder ?? 0) + 1 },
    });
  }

  static async updateAutoAssignRule(
    id: string,
    data: Prisma.TicketAutoAssignRuleUncheckedUpdateInput
  ) {
    const existing = await prisma.ticketAutoAssignRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Rule not found');
    const strategy = (data.strategy as string) ?? existing.strategy;
    const target = (data.targetUserId as string | null | undefined) ?? existing.targetUserId;
    if (strategy === 'SPECIFIC_AGENT' && !target) {
      throw new BadRequestError('Pick the agent this rule should assign to.');
    }
    return prisma.ticketAutoAssignRule.update({ where: { id }, data });
  }

  static async deleteAutoAssignRule(id: string) {
    const existing = await prisma.ticketAutoAssignRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Rule not found');
    await prisma.ticketAutoAssignRule.delete({ where: { id } });
    return { id, deleted: true };
  }

  // ── Escalation rules ───────────────────────────────────────────────────────

  static async listEscalationRules() {
    const count = await prisma.ticketEscalationRule.count();
    if (count === 0) {
      logger.info('Seeding default ticket escalation rules');
      await prisma.ticketEscalationRule.createMany({ data: DEFAULT_ESCALATION_RULES });
    }
    return prisma.ticketEscalationRule.findMany({
      orderBy: [{ sortOrder: 'asc' }, { thresholdHours: 'asc' }],
    });
  }

  static async createEscalationRule(data: Prisma.TicketEscalationRuleUncheckedCreateInput) {
    await this.listEscalationRules();
    const max = await prisma.ticketEscalationRule.aggregate({ _max: { sortOrder: true } });
    return prisma.ticketEscalationRule.create({
      data: { ...data, sortOrder: data.sortOrder ?? (max._max.sortOrder ?? 0) + 1 },
    });
  }

  static async updateEscalationRule(
    id: string,
    data: Prisma.TicketEscalationRuleUncheckedUpdateInput
  ) {
    const existing = await prisma.ticketEscalationRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Rule not found');
    return prisma.ticketEscalationRule.update({ where: { id }, data });
  }

  static async deleteEscalationRule(id: string) {
    const existing = await prisma.ticketEscalationRule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Rule not found');
    await prisma.ticketEscalationRule.delete({ where: { id } });
    return { id, deleted: true };
  }

  // ── Notification matrix ────────────────────────────────────────────────────

  static async listNotificationSettings() {
    const count = await prisma.ticketNotificationSetting.count();
    if (count === 0) {
      logger.info('Seeding default ticket notification settings');
      await prisma.ticketNotificationSetting.createMany({ data: DEFAULT_NOTIFICATION_SETTINGS });
    }
    const order = DEFAULT_NOTIFICATION_SETTINGS.map((s) => s.event);
    const rows = await prisma.ticketNotificationSetting.findMany();
    return rows.sort((a, b) => order.indexOf(a.event) - order.indexOf(b.event));
  }

  static async updateNotificationSetting(
    event: TicketNotificationEvent,
    data: Partial<{
      notifyUser: boolean;
      notifyAgent: boolean;
      notifyTeamLead: boolean;
      notifyAdmin: boolean;
      channels: string[];
    }>
  ) {
    await this.listNotificationSettings();
    return prisma.ticketNotificationSetting.upsert({
      where: { event },
      update: data,
      create: { event, ...data },
    });
  }

  /**
   * Resolved once per notification. Falls back to "tell everyone but the
   * customer" when a row is missing, so a brand-new event type never goes
   * silently undelivered to the desk.
   */
  static async getNotificationSetting(event: TicketNotificationEvent) {
    const row = await prisma.ticketNotificationSetting.findUnique({ where: { event } });
    if (row) return row;
    const fallback = DEFAULT_NOTIFICATION_SETTINGS.find((s) => s.event === event);
    return {
      event,
      notifyUser: fallback?.notifyUser ?? false,
      notifyAgent: fallback?.notifyAgent ?? true,
      notifyTeamLead: fallback?.notifyTeamLead ?? true,
      notifyAdmin: fallback?.notifyAdmin ?? true,
      channels: fallback?.channels ?? ['PUSH', 'IN_APP'],
    };
  }

  // ── Desk-wide settings ─────────────────────────────────────────────────────

  static async getDeskSettings() {
    const existing = await prisma.ticketDeskSettings.findUnique({ where: { id: '1' } });
    if (existing) return existing;
    return prisma.ticketDeskSettings.create({ data: { id: '1' } });
  }

  static async updateDeskSettings(
    data: Partial<{
      slaAlertLeadHours: number;
      alertAgent: boolean;
      alertTeamLead: boolean;
      alertAdmin: boolean;
      autoAssignEnabled: boolean;
      autoCloseAfterDays: number;
      askForRating: boolean;
      reopenWindowDays: number;
      supportPhone: string;
      supportEmail: string;
    }>
  ) {
    await this.getDeskSettings();
    return prisma.ticketDeskSettings.update({ where: { id: '1' }, data });
  }

  // ── Canned responses ───────────────────────────────────────────────────────

  static async listCannedResponses(options: { activeOnly?: boolean; categoryId?: string } = {}) {
    const count = await prisma.ticketCannedResponse.count();
    if (count === 0) {
      logger.info('Seeding default ticket canned responses');
      await prisma.ticketCannedResponse.createMany({ data: DEFAULT_CANNED_RESPONSES });
    }
    return prisma.ticketCannedResponse.findMany({
      where: {
        ...(options.activeOnly && { isActive: true }),
        // A response pinned to a category is offered on that category's
        // tickets; an unpinned one is offered everywhere.
        ...(options.categoryId && {
          OR: [{ categoryId: options.categoryId }, { categoryId: null }],
        }),
      },
      orderBy: [{ useCount: 'desc' }, { title: 'asc' }],
    });
  }

  static async createCannedResponse(data: {
    title: string;
    body: string;
    categoryId?: string;
    isActive?: boolean;
  }) {
    return prisma.ticketCannedResponse.create({ data });
  }

  static async updateCannedResponse(
    id: string,
    data: Partial<{ title: string; body: string; categoryId: string | null; isActive: boolean }>
  ) {
    const existing = await prisma.ticketCannedResponse.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Canned response not found');
    return prisma.ticketCannedResponse.update({ where: { id }, data });
  }

  static async deleteCannedResponse(id: string) {
    const existing = await prisma.ticketCannedResponse.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Canned response not found');
    await prisma.ticketCannedResponse.delete({ where: { id } });
    return { id, deleted: true };
  }

  /**
   * The whole config in one round trip — what the settings screen loads, and
   * what the app fetches to render its "raise a ticket" form.
   */
  static async getFullConfig() {
    const [categories, slaPolicies, autoAssignRules, escalationRules, notificationSettings, deskSettings] =
      await Promise.all([
        this.listCategories(),
        this.listSlaPolicies(),
        this.listAutoAssignRules(),
        this.listEscalationRules(),
        this.listNotificationSettings(),
        this.getDeskSettings(),
      ]);

    return {
      categories,
      slaPolicies,
      autoAssignRules,
      escalationRules,
      notificationSettings,
      deskSettings,
    };
  }
}

export default TicketConfigService;
