jest.mock('../../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    nursingService: { findMany: jest.fn() },
    labTest: { findMany: jest.fn() },
    speciality: { findMany: jest.fn() },
  },
}));
jest.mock('../../../src/modules/uploads/uploads.service', () => ({ UploadsService: {} }));

import prisma from '../../../src/utils/prisma';
import { AppServicesService } from '../../../src/modules/app-services/app-services.service';

describe('cached global service search', () => {
  beforeAll(() => {
    (prisma.nursingService.findMany as jest.Mock).mockResolvedValue([
      { id: 'n1', name: 'Injection at Home', description: 'Nurse home visit', type: 'Quick Care', iconUrl: 'n.png', basePrice: 499, bookedCount: 20 },
      { id: 'n2', name: 'Care visit', description: 'Injection and wound dressing', type: 'Nursing', iconUrl: null, basePrice: 399, bookedCount: 100 },
      { id: 'n3', name: 'Back rehabilitation', description: 'Mobility support', type: 'Physiotherapy', iconUrl: null, basePrice: 699, bookedCount: 5 },
      { id: 'n4', name: 'Elder assistance', description: 'At-home support', type: 'Caretaker', iconUrl: null, basePrice: 599, bookedCount: 4 },
      { id: 'n5', name: 'ECG Test', description: 'Cardiac tracing', type: 'Quick Care', iconUrl: null, basePrice: 599, bookedCount: 2 },
    ]);
    (prisma.labTest.findMany as jest.Mock).mockResolvedValue([
      { id: 'l1', name: 'Full Body Checkup', about: 'Lab screening at home', imageUrl: 'l.png', price: 999, originalPrice: 1999, parametersCount: 45, discountLabel: '50%', isFeatured: true },
    ]);
    (prisma.speciality.findMany as jest.Mock).mockResolvedValue([
      { id: 's1', name: 'Cardiologist', description: 'Heart specialist', iconUrl: 's.png' },
    ]);
  });

  it('ranks title above description, tolerates a typo, paginates, and never queries DB for a cached search', async () => {
    const first = await AppServicesService.searchServices('injection', 1, 1);
    expect(first.items.map((item) => item.id)).toEqual(['n1']);
    expect(first.hasMore).toBe(true);
    const second = await AppServicesService.searchServices('injection', 2, 1);
    expect(second.items.map((item) => item.id)).toEqual(['n2']);
    const fuzzy = await AppServicesService.searchServices('injction', 1, 12);
    expect(fuzzy.items[0].id).toBe('n1');
    const lab = await AppServicesService.searchServices('body', 1, 12);
    expect(lab.items[0].id).toBe('l1');
    const speciality = await AppServicesService.searchServices('heart', 1, 12);
    expect(speciality.items[0].id).toBe('s1');
    const everyWord = await AppServicesService.searchServices('ECG AT HOME', 1, 12);
    expect(everyWord.items[0].id).toBe('n5');
    expect(everyWord.items.map((item) => item.id)).toContain('n1');
    const popular = await AppServicesService.searchServices('', 1, 6);
    expect(popular.items.map((item) => item.id)).toEqual(expect.arrayContaining(['s1', 'n3', 'n4']));
    expect(popular.items.every((item) => item.kind !== 'LAB_TEST')).toBe(true);
    expect(prisma.nursingService.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.labTest.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.speciality.findMany).toHaveBeenCalledTimes(1);
  });
});
