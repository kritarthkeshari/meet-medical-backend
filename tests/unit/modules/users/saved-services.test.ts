import { UsersService } from '../../../../src/modules/users/users.service';
import prisma from '../../../../src/utils/prisma';

jest.mock('../../../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    nursingService: { findFirst: jest.fn(), findMany: jest.fn() },
    speciality: { findFirst: jest.fn(), findMany: jest.fn() },
    savedService: { findMany: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn() },
  },
}));

describe('saved services', () => {
  beforeEach(() => jest.clearAllMocks());

  it('rejects invalid types before writing', async () => {
    await expect(UsersService.saveService('user-1', 'ADMIN', 'item-1'))
      .rejects.toThrow('Invalid service reference.');
    expect(prisma.savedService.upsert).not.toHaveBeenCalled();
  });

  it('saves the canonical service id idempotently', async () => {
    (prisma.nursingService.findFirst as jest.Mock).mockResolvedValue({ id: 'service-1' });
    (prisma.savedService.upsert as jest.Mock).mockResolvedValue({ id: 'saved-1' });
    await UsersService.saveService('user-1', 'NURSING', 'Injection at Home');
    expect(prisma.savedService.upsert).toHaveBeenCalledWith({
      where: { userId_kind_referenceId: { userId: 'user-1', kind: 'NURSING', referenceId: 'service-1' } },
      create: { userId: 'user-1', kind: 'NURSING', referenceId: 'service-1' }, update: {},
    });
  });

  it('will not save an inactive or missing catalogue item', async () => {
    (prisma.speciality.findFirst as jest.Mock).mockResolvedValue(null);
    await expect(UsersService.saveService('user-1', 'SPECIALITY', 'gone'))
      .rejects.toThrow('Service not found.');
    expect(prisma.savedService.upsert).not.toHaveBeenCalled();
  });

  it('lists only active services saved by this user', async () => {
    (prisma.savedService.findMany as jest.Mock).mockResolvedValue([
      { id: 'saved-1', userId: 'user-1', kind: 'NURSING', referenceId: 'service-1', createdAt: new Date() },
      { id: 'saved-2', userId: 'user-1', kind: 'NURSING', referenceId: 'removed', createdAt: new Date() },
    ]);
    (prisma.nursingService.findMany as jest.Mock).mockResolvedValue([
      { id: 'service-1', name: 'Injection at Home' },
    ]);
    (prisma.speciality.findMany as jest.Mock).mockResolvedValue([]);
    const result = await UsersService.getSavedServices('user-1');
    expect(prisma.savedService.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: 'user-1' },
    }));
    expect(result).toHaveLength(1);
    expect(result[0].referenceId).toBe('service-1');
  });

  it('removes only the requesting user\'s matching saved item', async () => {
    await UsersService.unsaveService('user-1', 'NURSING', 'service-1');
    expect(prisma.savedService.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', kind: 'NURSING', referenceId: 'service-1' },
    });
  });
});
