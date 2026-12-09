import bcrypt from 'bcryptjs';
import { disconnectTeamSockets } from '../../config/socket';
import { Prisma, Role, UserStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger, { logAudit } from '../../utils/logger';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import {
  ADMIN_ONLY_AREAS, MAX_DAILY_DELETE_LIMIT, MODULES, SYSTEM_ROLES, normalizeDeleteGrant, normalizePermissions, type Permissions,
} from './modules';
import { newPortalHostname, normalizePortalHostname } from './portal-policy';
import { lastLogins } from './activity.service';

const roleSelect = {
  id: true, name: true, description: true, systemKey: true, permissions: true, loginDomains: true, createdAt: true, updatedAt: true,
  canDelete: true, dailyDeleteLimit: true,
  _count: { select: { members: true } },
  members: { select: { id: true, name: true, email: true, status: true, lastActiveAt: true }, orderBy: { name: 'asc' } },
} satisfies Prisma.AccessRoleSelect;

type RoleRow = Prisma.AccessRoleGetPayload<{ select: typeof roleSelect }>;

function shapeRole(r: RoleRow) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    isSystem: Boolean(r.systemKey),
    systemKey: r.systemKey,
    permissions: normalizePermissions(r.permissions),
    ...normalizeDeleteGrant(r),
    loginDomains: r.loginDomains,
    memberCount: r._count.members,
    members: r.members,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

const memberSelect = {
  id: true, name: true, email: true, phone: true, role: true, status: true, createdAt: true, lastActiveAt: true,
  accessRole: { select: { id: true, name: true, systemKey: true, loginDomains: true } },
} satisfies Prisma.UserSelect;

/**
 * Creates any predefined role (SYSTEM_ROLES) that does not exist yet. Existing
 * ones are left alone: an admin may have edited them, and those edits stay.
 */
export async function ensureSystemRoles(): Promise<void> {
  for (const def of SYSTEM_ROLES) {
    const existing = await prisma.accessRole.findUnique({ where: { systemKey: def.systemKey }, select: { id: true } });
    if (existing) continue;
    const data = { description: def.description, permissions: def.permissions as Prisma.InputJsonValue };
    // A custom role may already be using the name; the predefined one then takes a suffix.
    const taken = await prisma.accessRole.findUnique({ where: { name: def.name } });
    await prisma.accessRole.create({
      data: { ...data, systemKey: def.systemKey, name: taken ? `${def.name} (predefined)` : def.name },
    });
  }
}

/** Runs ensureSystemRoles at start-up without ever blocking or crashing the server. */
export function ensureSystemRolesInBackground(): void {
  ensureSystemRoles().catch((error) => logger.error(`Could not create the predefined admin roles: ${(error as Error).message}`));
}

export function catalogue() {
  return { modules: MODULES, adminOnly: ADMIN_ONLY_AREAS, levels: ['NONE', 'READ', 'WRITE'], maxDailyDeleteLimit: MAX_DAILY_DELETE_LIMIT };
}

// ---------------------------------------------------------------- roles

export async function listRoles() {
  await ensureSystemRoles();
  const rows = await prisma.accessRole.findMany({ select: roleSelect, orderBy: [{ systemKey: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }] });
  return rows.map(shapeRole);
}

function cleanName(name: string) {
  const value = name.trim().replace(/\s+/g, ' ');
  if (value.length < 2 || value.length > 60) throw new BadRequestError('Role name must be 2 to 60 characters.');
  return value;
}

function requireSomeAccess(permissions: Permissions) {
  if (!Object.keys(permissions).length) throw new BadRequestError('Give the role access to at least one module.');
}

type DeleteInput = { canDelete?: boolean; dailyDeleteLimit?: number | null };

/** The delete grant to store: a cap is kept only while deleting is allowed. */
function deleteGrantData(input: DeleteInput, current?: DeleteInput) {
  const canDelete = input.canDelete ?? current?.canDelete ?? false;
  const raw = input.dailyDeleteLimit !== undefined ? input.dailyDeleteLimit : current?.dailyDeleteLimit ?? null;
  if (raw != null && (!Number.isInteger(raw) || raw < 1 || raw > MAX_DAILY_DELETE_LIMIT)) {
    throw new BadRequestError(`Daily deletion limit must be a whole number from 1 to ${MAX_DAILY_DELETE_LIMIT}, or blank for no limit.`);
  }
  return { canDelete, dailyDeleteLimit: canDelete ? raw ?? null : null };
}

async function assertNameFree(name: string, exceptId?: string) {
  const clash = await prisma.accessRole.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId && { id: { not: exceptId } }) },
    select: { id: true },
  });
  if (clash) throw new ConflictError(`A role called "${name}" already exists.`);
}

export async function createRole(actorId: string, input: { name: string; description?: string | null; permissions: unknown; loginDomains: string[] } & DeleteInput) {
  const name = cleanName(input.name);
  const permissions = normalizePermissions(input.permissions);
  requireSomeAccess(permissions);
  await assertNameFree(name);
  const loginDomains = await validateLoginDomains(input.loginDomains);
  const row = await prisma.accessRole.create({
    data: { loginDomains, name, description: input.description?.trim() || null, permissions: permissions as Prisma.InputJsonValue, ...deleteGrantData(input), createdById: actorId },
    select: roleSelect,
  });
  logAudit('ACCESS_ROLE_CREATE', actorId, `Created role "${name}" ${JSON.stringify(permissions)} delete=${JSON.stringify(normalizeDeleteGrant(row))}`);
  return shapeRole(row);
}

async function findRole(id: string) {
  const role = await prisma.accessRole.findUnique({ where: { id } });
  if (!role) throw new NotFoundError('Role not found.');
  return role;
}

/** Every role, predefined ones included, can be edited by an admin. */
export async function updateRole(actorId: string, id: string, input: { name?: string; description?: string | null; permissions?: unknown; loginDomains?: string[] } & DeleteInput) {
  const role = await findRole(id);
  const data: Prisma.AccessRoleUpdateInput = {};
  if (input.loginDomains !== undefined) data.loginDomains = await validateLoginDomains(input.loginDomains);
  if (input.name !== undefined) {
    data.name = cleanName(input.name);
    await assertNameFree(data.name, id);
  }
  if (input.description !== undefined) data.description = input.description?.trim() || null;
  if (input.permissions !== undefined) {
    const permissions = normalizePermissions(input.permissions);
    requireSomeAccess(permissions);
    data.permissions = permissions as Prisma.InputJsonValue;
  }
  const deleteChanged = input.canDelete !== undefined || input.dailyDeleteLimit !== undefined;
  if (deleteChanged) Object.assign(data, deleteGrantData(input, role));
  const row = await prisma.accessRole.update({ where: { id }, data, select: roleSelect });
  if (input.loginDomains !== undefined || input.permissions !== undefined || deleteChanged) await disconnectTeamSockets(row.members.map((m) => m.id));
  logAudit('ACCESS_ROLE_UPDATE', actorId, `Updated role "${role.name}" → ${JSON.stringify({ ...input })}`);
  return shapeRole(row);
}

/** Puts a predefined role back to its original name, description and access. */
export async function resetRole(actorId: string, id: string) {
  const role = await findRole(id);
  const def = SYSTEM_ROLES.find((r) => r.systemKey === role.systemKey);
  if (!def) throw new BadRequestError('Only a predefined role has defaults to reset to.');
  const nameTaken = await prisma.accessRole.findFirst({
    where: { name: { equals: def.name, mode: 'insensitive' }, id: { not: id } }, select: { id: true },
  });
  const row = await prisma.accessRole.update({
    where: { id },
    data: {
      ...(!nameTaken && { name: def.name }),
      description: def.description,
      permissions: def.permissions as Prisma.InputJsonValue,
      canDelete: false,
      dailyDeleteLimit: null,
    },
    select: roleSelect,
  });
  await disconnectTeamSockets(row.members.map((m) => m.id));
  logAudit('ACCESS_ROLE_RESET', actorId, `Reset role "${role.name}" to its defaults`);
  return shapeRole(row);
}

export async function deleteRole(actorId: string, id: string) {
  const role = await findRole(id);
  // Predefined roles would come back on the next start-up, so they are kept.
  if (role.systemKey) throw new BadRequestError('Predefined roles cannot be deleted. Edit it, or reset it to its defaults.');
  const members = await prisma.user.count({ where: { accessRoleId: id } });
  if (members) throw new ConflictError(`${members} team member${members === 1 ? ' still has' : 's still have'} this role. Move them to another role first.`);
  await prisma.accessRole.delete({ where: { id } });
  logAudit('ACCESS_ROLE_DELETE', actorId, `Deleted role "${role.name}"`);
}

// ---------------------------------------------------------------- members

/** Everyone who can open the admin panel: administrators and team members. */
export async function listMembers() {
  const members = await prisma.user.findMany({
    where: { role: { in: [Role.ADMIN, Role.TEAM_MEMBER] } },
    select: memberSelect,
    orderBy: [{ role: 'asc' }, { createdAt: 'desc' }],
  });
  const logins = await lastLogins(members.map((m) => m.id)).catch(() => new Map<string, Date>());
  return members.map((m) => ({ ...m, lastLoginAt: logins.get(m.id) ?? null }));
}

/** One person's profile for the detail panel, with their last sign-in. */
export async function getMember(id: string) {
  const member = await prisma.user.findFirst({
    where: { id, role: { in: [Role.ADMIN, Role.TEAM_MEMBER] } },
    select: { ...memberSelect, accessRole: { select: { id: true, name: true, systemKey: true, permissions: true, loginDomains: true, canDelete: true, dailyDeleteLimit: true } } },
  });
  if (!member) throw new NotFoundError('Team member not found.');
  const logins = await lastLogins([id]).catch(() => new Map<string, Date>());
  return {
    ...member,
    accessRole: member.accessRole && { ...member.accessRole, permissions: normalizePermissions(member.accessRole.permissions), ...normalizeDeleteGrant(member.accessRole) },
    lastLoginAt: logins.get(id) ?? null,
  };
}

async function assertRole(accessRoleId: string) {
  const role = await prisma.accessRole.findUnique({ where: { id: accessRoleId }, select: { id: true } });
  if (!role) throw new BadRequestError('Choose a valid role.');
}

// ---------------------------------------------------------------- uniqueness

/**
 * Every way an Indian mobile number is stored across Docnity: "+91XXXXXXXXXX",
 * "91XXXXXXXXXX", "0XXXXXXXXXX" and "XXXXXXXXXX" (the original admin row uses
 * the last). An exact match on one spelling would miss the others.
 */
export function phoneVariants(phone: string): string[] {
  const digits = phone.replace(/\D/g, '');
  const ten = digits.slice(-10);
  if (ten.length !== 10) return [phone.trim()];
  return Array.from(new Set([`+91${ten}`, `91${ten}`, `0${ten}`, ten, phone.trim()]));
}

const ROLE_WORD: Record<string, string> = {
  ADMIN: 'an administrator', TEAM_MEMBER: 'a team member', PATIENT: 'a patient', STAFF: 'a provider',
  VENDOR: 'a vendor', SUPPORT_AGENT: 'a support agent',
};
const owner = (role: Role) => ROLE_WORD[role] ?? 'another';

/**
 * Whether an email and/or phone is free for a new (or edited) admin-panel account.
 * Checks every account on the platform, not only team members: a person can
 * hold just one Docnity account per email and per phone.
 */
export async function checkAvailability(input: { email?: string; phone?: string; exceptId?: string }) {
  const notSelf = input.exceptId ? { id: { not: input.exceptId } } : {};
  const email = input.email?.trim().toLowerCase();
  const [byEmail, byPhone] = await Promise.all([
    email ? prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' }, ...notSelf }, select: { role: true } }) : null,
    input.phone ? prisma.user.findFirst({ where: { phone: { in: phoneVariants(input.phone) }, ...notSelf }, select: { role: true } }) : null,
  ]);
  return {
    email: email ? { available: !byEmail, ...(byEmail && { message: `Already used by ${owner(byEmail.role)} account.` }) } : null,
    phone: input.phone ? { available: !byPhone, ...(byPhone && { message: `Already used by ${owner(byPhone.role)} account.` }) } : null,
  };
}

async function assertAvailable(input: { email?: string; phone?: string; exceptId?: string }) {
  const result = await checkAvailability(input);
  if (result.email && !result.email.available) throw new ConflictError(`This email is ${result.email.message!.charAt(0).toLowerCase()}${result.email.message!.slice(1)}`);
  if (result.phone && !result.phone.available) throw new ConflictError(`This mobile number is ${result.phone.message!.charAt(0).toLowerCase()}${result.phone.message!.slice(1)}`);
}

export async function createMember(actorId: string, input: { name: string; email: string; phone?: string | null; password: string; accessRoleId: string }) {
  const email = input.email.trim().toLowerCase();
  const rawPhone = input.phone?.trim();
  if (rawPhone && !/^\+91[6-9]\d{9}$/.test(rawPhone)) throw new BadRequestError('Enter a valid 10-digit Indian mobile number with +91, or leave it blank.');
  const phone = rawPhone || null;
  await assertRole(input.accessRoleId);
  // Never convert an existing account: that is how an admin was once locked out
  // (their row was turned into a support agent). A team member is always new,
  // so the email and the phone (in any spelling) must be unused everywhere.
  await assertAvailable({ email, ...(phone && { phone }) });
  const user = await prisma.user.create({
    data: {
      name: input.name.trim(),
      email,
      phone,
      passwordHash: await bcrypt.hash(input.password, 10),
      role: Role.TEAM_MEMBER,
      status: UserStatus.ACTIVE,
      accessRoleId: input.accessRoleId,
    },
    select: memberSelect,
  });
  logAudit('TEAM_MEMBER_CREATE', actorId, `Added team member ${user.id} (${email}) with role ${input.accessRoleId}`);
  return user;
}

export async function updateMember(
  actorId: string,
  id: string,
  input: { name?: string; email?: string; accessRoleId?: string; status?: 'ACTIVE' | 'INACTIVE'; password?: string },
) {
  const user = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true } });
  if (!user) throw new NotFoundError('Team member not found.');
  if (user.role !== Role.TEAM_MEMBER) throw new BadRequestError('Administrator accounts are not managed here.');

  const data: Prisma.UserUpdateInput = {};
  if (input.name !== undefined) data.name = input.name.trim();
  if (input.email !== undefined) {
    const email = input.email.trim().toLowerCase();
    await assertAvailable({ email, exceptId: id });
    data.email = email;
  }
  if (input.accessRoleId !== undefined) {
    await assertRole(input.accessRoleId);
    data.accessRole = { connect: { id: input.accessRoleId } };
  }
  if (input.status !== undefined) data.status = input.status;
  if (input.password) data.passwordHash = await bcrypt.hash(input.password, 10);

  const updated = await prisma.user.update({ where: { id }, data, select: memberSelect });
  if (input.accessRoleId !== undefined || input.status !== undefined) await disconnectTeamSockets([id]);
  logAudit('TEAM_MEMBER_UPDATE', actorId, `Updated team member ${id}: ${Object.keys(input).filter((k) => k !== 'password').join(', ')}${input.password ? ', password' : ''}`);
  return updated;
}

// Registering a hostname does not change public DNS, Nginx or certificates.
export async function listPortals() {
  const hosts = ['nkyadmin', 'admin', 'ops', 'editor', 'support', 'helpdesk', 'manage'].map((p) => newPortalHostname(p));
  if (process.env.NODE_ENV !== 'production') hosts.push('localhost');
  await prisma.adminPortal.createMany({ data: hosts.map((hostname) => ({ hostname })), skipDuplicates: true });
  return prisma.adminPortal.findMany({ orderBy: { hostname: 'asc' } });
}

export async function registerPortal(actorId: string, input: { subdomain: string }) {
  const hostname = newPortalHostname(input.subdomain);
  const portal = await prisma.adminPortal.upsert({ where: { hostname }, create: { hostname }, update: {} });
  logAudit('ADMIN_PORTAL_REGISTER', actorId, `Registered admin portal ${hostname}; DNS and HTTPS setup required`);
  return portal;
}

async function validateLoginDomains(input: string[]) {
  if (!Array.isArray(input) || !input.length || input.length > 20) throw new BadRequestError('Assign at least one login domain (maximum 20).');
  const domains = [...new Set(input.map((value) => normalizePortalHostname(value)))];
  if (domains.some((v) => !v)) throw new BadRequestError('Choose valid login domains.');
  await listPortals();
  const known = await prisma.adminPortal.count({ where: { hostname: { in: domains as string[] } } });
  if (known !== domains.length) throw new BadRequestError('Register each login domain before assigning it to a role.');
  return domains as string[];
}
