jest.mock('../../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    appConfig: { findUnique: jest.fn(), upsert: jest.fn() },
    nursingService: { findMany: jest.fn(), count: jest.fn() },
  },
}));
jest.mock('../../../src/modules/uploads/uploads.service', () => ({ UploadsService: {} }));

import prisma from '../../../src/utils/prisma';
import { AppServicesService } from '../../../src/modules/app-services/app-services.service';

const catalog = [
  { id: 'inj', name: 'Injection at Home', type: 'QUICK', iconUrl: null, description: '', basePrice: null, displayOrder: 1 },
  { id: 'physio', name: 'Back Pain Physiotherapy', type: 'PHYSIOTHERAPY', iconUrl: null, description: '', basePrice: null, displayOrder: 2 },
  { id: 'care', name: 'Elder Care Visit', type: 'CARETAKER', iconUrl: null, description: '', basePrice: null, displayOrder: 3 },
];

describe('Instant Booking configuration', () => {
  beforeEach(() => {
    (prisma.nursingService.findMany as jest.Mock).mockResolvedValue(catalog);
    (prisma.appConfig.findUnique as jest.Mock).mockResolvedValue(null);
  });

  it('uses specific home-care services and symptom consultation by default', async () => {
    const result = await AppServicesService.getInstantBookingConfig();
    expect(result.source).toBe('default');
    expect(result.items.map((item) => item.name)).toEqual([
      'Injection at Home', 'Consultation for Symptoms', 'Back Pain Physiotherapy', 'Elder Care Visit',
    ]);
  });

  it('uses only selected active services in the saved order', async () => {
    (prisma.appConfig.findUnique as jest.Mock).mockResolvedValue({ value: '["physio","inj"]' });
    const result = await AppServicesService.getInstantBookingConfig();
    expect(result.source).toBe('admin');
    expect(result.items.map((item) => item.id)).toEqual(['physio', 'inj']);
  });

  it('returns defaults after the selection is cleared', async () => {
    (prisma.appConfig.findUnique as jest.Mock).mockResolvedValue({ value: '[]' });
    const result = await AppServicesService.getInstantBookingConfig();
    expect(result.source).toBe('default');
  });

  it('refuses inactive or unknown IDs when saving', async () => {
    (prisma.nursingService.count as jest.Mock).mockResolvedValue(0);
    await expect(AppServicesService.saveInstantBooking(['missing'])).rejects.toThrow();
    expect(prisma.appConfig.upsert).not.toHaveBeenCalled();
  });
});
