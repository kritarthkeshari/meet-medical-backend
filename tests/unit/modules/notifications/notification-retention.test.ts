jest.mock('../../../../src/utils/prisma', () => ({
  __esModule: true,
  default: { notification: { deleteMany: jest.fn() } },
}));

import prisma from '../../../../src/utils/prisma';
import { purgeExpiredNotifications } from '../../../../src/modules/notifications/notification-retention';

describe('notification retention', () => {
  it('deletes only app inbox notifications older than seven days', async () => {
    (prisma.notification.deleteMany as jest.Mock).mockResolvedValue({ count: 3 });

    const count = await purgeExpiredNotifications(new Date('2026-10-06T00:00:00.000Z'));

    expect(count).toBe(3);
    expect(prisma.notification.deleteMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date('2026-09-29T00:00:00.000Z') } },
    });
  });
});
