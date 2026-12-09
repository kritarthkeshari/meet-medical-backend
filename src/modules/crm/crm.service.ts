import prisma from '../../utils/prisma';
import { NotFoundError } from '../../utils/errors';
import logger from '../../utils/logger';

export class CrmService {
  /**
   * Create a new CRM lead.
   */
  static async createLead(data: { name: string; phone: string; source: string; notes?: string }) {
    const lead = await prisma.crmLead.create({
      data: {
        name: data.name,
        phone: data.phone,
        source: data.source,
        notes: data.notes || null,
        status: 'NEW',
      },
    });

    logger.info(`CRM lead created: ${lead.id} | Name: ${data.name} | Source: ${data.source}`);
    return lead;
  }

  /**
   * Get leads with optional filtering and pagination.
   */
  static async getLeads(filters: { status?: string; source?: string; page?: number; limit?: number }) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const whereClause: any = {};
    if (filters.status) whereClause.status = filters.status;
    if (filters.source) whereClause.source = filters.source;

    const [leads, total] = await Promise.all([
      prisma.crmLead.findMany({
        where: whereClause,
        orderBy: [{ lastActivityAt: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.crmLead.count({ where: whereClause }),
    ]);

    return {
      leads,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get a single lead by ID.
   */
  static async getLeadById(leadId: string) {
    const lead = await prisma.crmLead.findUnique({
      where: { id: leadId },
    });

    if (!lead) throw new NotFoundError('CRM lead not found.');
    return lead;
  }

  /**
   * Update a lead's details or status.
   */
  static async updateLead(leadId: string, data: any) {
    const lead = await prisma.crmLead.findUnique({
      where: { id: leadId },
    });

    if (!lead) throw new NotFoundError('CRM lead not found.');

    // A captured lead closed through this older endpoint must give up its open
    // slot, or the same patient could never be captured for that service again.
    const closing = data?.status === 'CONVERTED' || data?.status === 'LOST';
    const updatedLead = await prisma.crmLead.update({
      where: { id: leadId },
      data: closing ? { ...data, openKey: null, closedAt: lead.closedAt ?? new Date() } : data,
    });

    logger.info(`CRM lead ${leadId} updated. New status: ${updatedLead.status}`);
    return updatedLead;
  }

  /**
   * Delete a lead.
   */
  static async deleteLead(leadId: string) {
    const lead = await prisma.crmLead.findUnique({
      where: { id: leadId },
    });

    if (!lead) throw new NotFoundError('CRM lead not found.');

    await prisma.crmLead.delete({
      where: { id: leadId },
    });

    logger.info(`CRM lead ${leadId} deleted`);
    return { message: 'Lead deleted successfully' };
  }

  /**
   * Get pipeline statistics: count of leads grouped by status.
   */
  static async getLeadStats() {
    const stats = await prisma.crmLead.groupBy({
      by: ['status'],
      _count: { id: true },
    });

    const totalLeads = await prisma.crmLead.count();

    // Also get source breakdown
    const sourceStats = await prisma.crmLead.groupBy({
      by: ['source'],
      _count: { id: true },
    });

    return {
      totalLeads,
      byStatus: stats.map((s) => ({
        status: s.status,
        count: s._count.id,
      })),
      bySource: sourceStats.map((s) => ({
        source: s.source,
        count: s._count.id,
      })),
    };
  }
}
