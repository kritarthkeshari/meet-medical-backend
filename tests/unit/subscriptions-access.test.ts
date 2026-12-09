import { decide, normalizePermissions } from '../../src/modules/access-control/modules';

const req = (method: string, path: string, body: unknown = {}) => ({ method, path, body });
const base = '/api/v1/subscriptions/admin';

describe('care subscriptions follow the role grants', () => {
  const viewer = normalizePermissions({ subscriptions: 'READ' });
  const manager = normalizePermissions({ subscriptions: 'WRITE' });
  const finance = normalizePermissions({ finance: 'WRITE' });

  it('lets a view-only role read plans, subscribers and price quotes, and nothing more', () => {
    expect(decide(req('GET', `${base}/plans`), viewer)).toMatchObject({ allowed: true, module: 'subscriptions' });
    expect(decide(req('GET', `${base}/subscriptions/abc`), viewer)).toMatchObject({ allowed: true });
    expect(decide(req('POST', `${base}/quote`), viewer)).toMatchObject({ allowed: true });
    expect(decide(req('POST', `${base}/subscriptions`), viewer)).toMatchObject({ allowed: false, reason: 'NO_ACCESS' });
    expect(decide(req('PUT', `${base}/plans/abc`), viewer)).toMatchObject({ allowed: false });
  });

  it('lets a write role create plans, assign subscriptions and run visits', () => {
    for (const r of [
      req('POST', `${base}/plans`),
      req('POST', `${base}/subscriptions`),
      req('POST', `${base}/subscriptions/abc/providers`),
      req('POST', `${base}/visits/abc/complete-override`),
    ]) expect(decide(r, manager)).toMatchObject({ allowed: true, level: 'WRITE' });
  });

  it('lets a viewer see the visit desk and candidates, but only a writer assigns or moves a visit', () => {
    expect(decide(req('GET', `${base}/visits`), viewer)).toMatchObject({ allowed: true });
    expect(decide(req('GET', `${base}/visits/abc/candidates`), viewer)).toMatchObject({ allowed: true });
    expect(decide(req('PATCH', `${base}/visits/abc`), viewer)).toMatchObject({ allowed: false });
    expect(decide(req('PATCH', `${base}/visits/abc/location`), viewer)).toMatchObject({ allowed: false });
    expect(decide(req('PATCH', `${base}/visits/abc`), manager)).toMatchObject({ allowed: true, level: 'WRITE' });
    expect(decide(req('PATCH', `${base}/visits/abc/location`), manager)).toMatchObject({ allowed: true, level: 'WRITE' });
  });

  it('needs the delete grant to delete plans, offers or reports', () => {
    for (const path of [`${base}/plans/abc`, `${base}/offers/abc`, `${base}/subscriptions/abc/reports/def`]) {
      expect(decide(req('DELETE', path), manager)).toMatchObject({ allowed: false, reason: 'DELETE' });
      expect(decide(req('DELETE', path), manager, { canDelete: true, dailyDeleteLimit: null })).toMatchObject({ allowed: true, level: 'DELETE' });
    }
  });

  it('is its own module: a finance role does not reach it', () => {
    expect(decide(req('GET', `${base}/plans`), finance)).toMatchObject({ allowed: false, reason: 'NO_ACCESS' });
  });
});
