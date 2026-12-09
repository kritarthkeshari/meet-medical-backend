const mockPrisma = {
  crmLead: { create: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), delete: jest.fn(), count: jest.fn(), groupBy: jest.fn() },
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));

import { CrmService } from '../../../../src/modules/crm/crm.service';

describe('CrmService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('createLead', () => {
    it('should create a lead with NEW status', async () => {
      mockPrisma.crmLead.create.mockResolvedValue({
        id: 'lead-1', name: 'John', phone: '+1234', source: 'Website', status: 'NEW',
      });
      const result = await CrmService.createLead({ name: 'John', phone: '+1234', source: 'Website' });
      expect(result.status).toBe('NEW');
    });
  });

  describe('getLeads', () => {
    it('should return paginated leads with defaults', async () => {
      mockPrisma.crmLead.findMany.mockResolvedValue([{ id: 'l1' }]);
      mockPrisma.crmLead.count.mockResolvedValue(1);

      const result = await CrmService.getLeads({});
      expect(result.leads).toHaveLength(1);
      expect(result.pagination.page).toBe(1);
      expect(result.pagination.limit).toBe(20);
    });

    it('should apply status filter', async () => {
      mockPrisma.crmLead.findMany.mockResolvedValue([]);
      mockPrisma.crmLead.count.mockResolvedValue(0);

      await CrmService.getLeads({ status: 'CONTACTED' });
      expect(mockPrisma.crmLead.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ status: 'CONTACTED' }) })
      );
    });

    it('should apply pagination correctly', async () => {
      mockPrisma.crmLead.findMany.mockResolvedValue([]);
      mockPrisma.crmLead.count.mockResolvedValue(50);

      const result = await CrmService.getLeads({ page: 3, limit: 10 });
      expect(result.pagination.totalPages).toBe(5);
      expect(mockPrisma.crmLead.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 20, take: 10 })
      );
    });
  });

  describe('getLeadById', () => {
    it('should throw if lead not found', async () => {
      mockPrisma.crmLead.findUnique.mockResolvedValue(null);
      await expect(CrmService.getLeadById('invalid')).rejects.toThrow(/not found/);
    });
  });

  describe('updateLead', () => {
    it('should throw if lead not found', async () => {
      mockPrisma.crmLead.findUnique.mockResolvedValue(null);
      await expect(CrmService.updateLead('invalid', { status: 'CONTACTED' })).rejects.toThrow(/not found/);
    });

    it('should update lead on success', async () => {
      mockPrisma.crmLead.findUnique.mockResolvedValue({ id: 'l1' });
      mockPrisma.crmLead.update.mockResolvedValue({ id: 'l1', status: 'CONTACTED' });
      const result = await CrmService.updateLead('l1', { status: 'CONTACTED' });
      expect(result.status).toBe('CONTACTED');
    });
  });

  describe('deleteLead', () => {
    it('should throw if lead not found', async () => {
      mockPrisma.crmLead.findUnique.mockResolvedValue(null);
      await expect(CrmService.deleteLead('invalid')).rejects.toThrow(/not found/);
    });

    it('should delete and return message', async () => {
      mockPrisma.crmLead.findUnique.mockResolvedValue({ id: 'l1' });
      mockPrisma.crmLead.delete.mockResolvedValue({});
      const result = await CrmService.deleteLead('l1');
      expect(result.message).toContain('deleted');
    });
  });

  describe('getLeadStats', () => {
    it('should return aggregated stats', async () => {
      mockPrisma.crmLead.groupBy.mockResolvedValueOnce([
        { status: 'NEW', _count: { id: 5 } },
        { status: 'CONTACTED', _count: { id: 3 } },
      ]);
      mockPrisma.crmLead.count.mockResolvedValue(8);
      mockPrisma.crmLead.groupBy.mockResolvedValueOnce([
        { source: 'Website', _count: { id: 4 } },
        { source: 'App', _count: { id: 4 } },
      ]);

      const result = await CrmService.getLeadStats();
      expect(result.totalLeads).toBe(8);
      expect(result.byStatus).toHaveLength(2);
      expect(result.bySource).toHaveLength(2);
    });
  });
});
