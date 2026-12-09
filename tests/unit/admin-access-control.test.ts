import { Role } from '@prisma/client';
import {
  MODULE_KEYS, SYSTEM_ROLES, canWatch, decide, findRule, normalizePermissions,
} from '../../src/modules/access-control/modules';

const req = (method: string, path: string, body: unknown = {}) => ({ method, path, body });

describe('admin access decisions', () => {
  const editor = normalizePermissions({ website: 'WRITE', media: 'WRITE', services: 'READ' });

  it('allows reads and writes the role grants', () => {
    expect(decide(req('GET', '/api/v1/website/pages'), editor)).toMatchObject({ allowed: true, module: 'website' });
    expect(decide(req('PATCH', '/api/v1/website/pages/abc'), editor)).toMatchObject({ allowed: true, level: 'WRITE' });
  });

  it('keeps App Management separate from Services', () => {
    // Services: view only does not reveal the app home-screen settings.
    expect(decide(req('GET', '/api/v1/app-services/instant-booking/admin'), editor)).toMatchObject({ allowed: false, reason: 'NO_ACCESS' });
    expect(decide(req('GET', '/api/v1/settings/admin/service-sliders'), editor)).toMatchObject({ allowed: false });
    const app = normalizePermissions({ app: 'WRITE' });
    expect(decide(req('PUT', '/api/v1/app-services/instant-booking'), app)).toMatchObject({ allowed: true, module: 'app' });
    expect(decide(req('PATCH', '/api/v1/app-services/abc'), app)).toMatchObject({ allowed: false });
  });

  it('refuses writes on a read-only module with a clear message', () => {
    const d = decide(req('POST', '/api/v1/app-services'), editor);
    expect(d).toMatchObject({ allowed: false, reason: 'NO_ACCESS' });
    expect(d.allowed === false && d.message).toMatch(/can view .* but not change/);
  });

  it('refuses modules the role does not include', () => {
    expect(decide(req('GET', '/api/v1/admin/razorpay-payments'), editor)).toMatchObject({ allowed: false, reason: 'NO_ACCESS' });
  });

  it('refuses deletes when the role has no delete grant, even with write access', () => {
    const all = normalizePermissions(Object.fromEntries(MODULE_KEYS.map((k) => [k, 'WRITE'])));
    for (const r of [
      req('DELETE', '/api/v1/website/pages/abc'),
      req('DELETE', '/api/v1/admin/users/abc'),
      req('POST', '/api/v1/admin/media/delete'),
      req('DELETE', '/api/v1/website/pages/abc/permanent'),
      req('POST', '/api/v1/website/pages/bulk', { action: 'TRASH', ids: [] }),
    ]) {
      expect(decide(r, all)).toMatchObject({ allowed: false, reason: 'DELETE' });
    }
    expect(decide(req('POST', '/api/v1/website/pages/bulk', { action: 'PUBLISH' }), all)).toMatchObject({ allowed: true });
  });

  it('keeps System Control and Roles & Access for administrators only', () => {
    const all = normalizePermissions(Object.fromEntries(MODULE_KEYS.map((k) => [k, 'WRITE'])));
    expect(decide(req('GET', '/api/v1/admin/system'), all)).toMatchObject({ allowed: false, reason: 'ADMIN_ONLY' });
    expect(decide(req('GET', '/api/v1/admin/access/roles'), all)).toMatchObject({ allowed: false, reason: 'ADMIN_ONLY' });
  });

  it('ignores query strings and unknown modules or levels', () => {
    expect(findRule('GET', '/api/v1/admin/bookings?page=2')?.modules).toContain('dashboard');
    expect(normalizePermissions({ website: 'ADMIN', nope: 'WRITE', crm: 'READ' })).toEqual({ crm: 'READ' });
  });

  it('only lets team members watch live feeds their role covers', () => {
    expect(canWatch({ role: Role.ADMIN }, 'providers')).toBe(true);
    expect(canWatch({ role: Role.TEAM_MEMBER, access: { permissions: { providers: 'READ' } } }, 'providers')).toBe(true);
    expect(canWatch({ role: Role.TEAM_MEMBER, access: { permissions: { website: 'WRITE' } } }, 'providers')).toBe(false);
    expect(canWatch({ role: Role.PATIENT }, 'providers')).toBe(false);
  });

  it('defines the predefined roles with valid permissions only', () => {
    expect(SYSTEM_ROLES.map((r) => r.name)).toEqual(['Support Agent', 'Content Editor', 'Service Manager']);
    for (const r of SYSTEM_ROLES) expect(normalizePermissions(r.permissions)).toEqual(r.permissions);
  });
});

// Coverage of every admin endpoint is checked by `npm run test:admin-access`
// (scripts/check-admin-access.ts): Jest cannot load the whole app.


describe('independent website inbox permissions', () => {
  const areas = {
    website: '/api/v1/website/pages',
    website_submissions: '/api/v1/website-forms/submissions',
    newsletter: '/api/v1/website-forms/newsletter',
  } as const;

  it.each(Object.keys(areas))('%s never grants the other website areas', (module) => {
    for (const level of ['READ', 'WRITE']) {
      const permissions = normalizePermissions({ [module]: level });
      for (const [target, path] of Object.entries(areas)) {
        expect(decide(req('GET', path), permissions).allowed).toBe(module === target);
        expect(decide(req('PATCH', `${path}/record`), permissions).allowed).toBe(module === target && level === 'WRITE');
        expect(decide(req('DELETE', `${path}/record`), permissions)).toMatchObject({ allowed: false, reason: 'DELETE' });
        expect(decide(req('DELETE', `${path}/record`), permissions, { canDelete: true, dailyDeleteLimit: null }).allowed).toBe(module === target && level === 'WRITE');
      }
    }
  });

  it('does not grant website permissions to unknown form routes', () => {
    expect(decide(req('GET', '/api/v1/website-forms/unknown'), { website: 'WRITE' })).toMatchObject({ allowed: false, reason: 'ADMIN_ONLY' });
  });
});
