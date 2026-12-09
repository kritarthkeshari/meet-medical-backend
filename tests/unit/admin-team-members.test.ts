jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: {
  user: { findFirst: jest.fn(), create: jest.fn() },
  accessRole: { findUnique: jest.fn() },
} }));
jest.mock('../../src/config/socket', () => ({ disconnectTeamSockets: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { error: jest.fn() }, logAudit: jest.fn() }));
jest.mock('../../src/modules/access-control/activity.service', () => ({ lastLogins: jest.fn() }));
jest.mock('bcryptjs', () => ({ __esModule: true, default: { hash: jest.fn().mockResolvedValue('password-hash') } }));

import prisma from '../../src/utils/prisma';
import { createMember } from '../../src/modules/access-control/access.service';
import { createMemberBody } from '../../src/modules/access-control/member.schema';

const input = { name: 'Editor', email: 'editor@example.test', password: 'GoodPassword123!', accessRoleId: '10000000-0000-4000-8000-000000000001' };

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.accessRole.findUnique as jest.Mock).mockResolvedValue({ id: input.accessRoleId });
  (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
  (prisma.user.create as jest.Mock).mockImplementation(async ({ data }) => ({ id: 'new-member', ...data }));
});

test.each([undefined, null, '', '   '])('allows an email-only team member with phone %p', async (phone) => {
  const parsed = createMemberBody.parse({ ...input, phone });
  const member = await createMember('admin', parsed);
  expect(member.phone).toBeNull();
  expect(prisma.user.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ phone: null, email: input.email, role: 'TEAM_MEMBER' }) }));
  expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
  expect((prisma.user.findFirst as jest.Mock).mock.calls[0][0].where).not.toHaveProperty('phone');
});

test('preserves valid optional numbers and their uniqueness checks', async () => {
  const phone = '+919876543210';
  const member = await createMember('admin', createMemberBody.parse({ ...input, phone }));
  expect(member.phone).toBe(phone);
  expect(prisma.user.findFirst).toHaveBeenCalledTimes(2);
  expect((prisma.user.findFirst as jest.Mock).mock.calls[1][0].where.phone.in).toContain(phone);
});

test.each(['+91', '123', '+911234567890', 'invalid'])('rejects invalid supplied phone %s', (phone) => {
  expect(createMemberBody.safeParse({ ...input, phone }).success).toBe(false);
});

test('requires email and still rejects duplicate email without a phone', async () => {
  expect(createMemberBody.safeParse({ ...input, email: '' }).success).toBe(false);
  (prisma.user.findFirst as jest.Mock).mockResolvedValue({ role: 'ADMIN' });
  await expect(createMember('admin', input)).rejects.toThrow(/email/);
  expect(prisma.user.create).not.toHaveBeenCalled();
});

test('rejects a duplicate optional phone without creating an account', async () => {
  (prisma.user.findFirst as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce({ role: 'PATIENT' });
  await expect(createMember('admin', { ...input, phone: '+919876543210' })).rejects.toThrow(/mobile/);
  expect(prisma.user.create).not.toHaveBeenCalled();
});
