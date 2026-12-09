/** Lead totals behind the sidebar "New Leads (last 24 hrs)" badge and the overview's lifetime count. */

const mockPrisma = { crmLead: { count: jest.fn() } };

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
jest.mock('../../../../src/utils/emitter', () => ({ __esModule: true, default: { on: jest.fn(), emit: jest.fn() } }));
jest.mock('../../../../src/modules/admin-notifications/admin-notifications.hooks', () => ({}));

import { Role } from '@prisma/client';
import { leadCounts, NEW_LEAD_WINDOW_HOURS } from '../../../../src/modules/crm/leads.service';

const now = new Date('2026-11-18T12:00:00Z');

beforeEach(() => {
  mockPrisma.crmLead.count.mockReset();
  mockPrisma.crmLead.count.mockResolvedValueOnce(412).mockResolvedValueOnce(57).mockResolvedValueOnce(9);
});

describe('leadCounts', () => {
  it('counts every lead, the converted ones and the last 24 hours for an admin', async () => {
    const result = await leadCounts({ id: 'admin', role: Role.ADMIN }, now);

    expect(NEW_LEAD_WINDOW_HOURS).toBe(24);
    expect(result).toEqual({ lifetime: 412, lifetimeConverted: 57, last24h: 9, windowHours: 24, since: new Date('2026-11-17T12:00:00Z') });
    const [all, converted, recent] = mockPrisma.crmLead.count.mock.calls.map((c) => c[0].where);
    expect(all).toEqual({});
    expect(converted).toEqual({ AND: [{}, { status: 'CONVERTED' }] });
    expect(recent).toEqual({ AND: [{}, { createdAt: { gte: new Date('2026-11-17T12:00:00Z') } }] });
  });

  it("limits a support agent's counts to their own leads", async () => {
    await leadCounts({ id: 'agent-1', role: Role.SUPPORT_AGENT }, now);
    const wheres = mockPrisma.crmLead.count.mock.calls.map((c) => c[0].where);
    expect(wheres[0]).toEqual({ assignedToId: 'agent-1' });
    expect(wheres[2].AND[0]).toEqual({ assignedToId: 'agent-1' });
  });
});
