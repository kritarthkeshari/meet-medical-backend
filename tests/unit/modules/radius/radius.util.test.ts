import { resolveEffectiveRadiusKm } from '../../../../src/modules/radius/radius.util';

describe('resolveEffectiveRadiusKm', () => {
  const locked = { serviceRadiusKm: 8, radiusLockedByAdmin: true };
  const unlocked = { serviceRadiusKm: 20, radiusLockedByAdmin: false };

  describe('when the admin has locked the radius', () => {
    it('ignores a wider client request', () => {
      expect(resolveEffectiveRadiusKm(locked, 100).radiusKm).toBe(8);
    });

    it('ignores a narrower client request too — the value is absolute', () => {
      expect(resolveEffectiveRadiusKm(locked, 2).radiusKm).toBe(8);
    });

    it('reports the lock so the app can disable the slider', () => {
      expect(resolveEffectiveRadiusKm(locked, 100).radiusLocked).toBe(true);
    });
  });

  // Radius is locked by default now; unlocked only happens when an admin
  // explicitly passes lock:false via PATCH /radius/admin/staff/:id/radius.
  describe('when an admin has explicitly unlocked the radius', () => {
    it('lets the client narrow the search', () => {
      expect(resolveEffectiveRadiusKm(unlocked, 5).radiusKm).toBe(5);
    });

    it('clamps a request wider than the stored value', () => {
      expect(resolveEffectiveRadiusKm(unlocked, 100).radiusKm).toBe(20);
    });

    it('falls back to the stored value when the client sends nothing', () => {
      expect(resolveEffectiveRadiusKm(unlocked).radiusKm).toBe(20);
      expect(resolveEffectiveRadiusKm(unlocked, null).radiusKm).toBe(20);
    });

    it('ignores a non-finite request rather than producing NaN', () => {
      expect(resolveEffectiveRadiusKm(unlocked, NaN).radiusKm).toBe(20);
    });
  });

  it('echoes back what the client asked for, for diagnostics', () => {
    expect(resolveEffectiveRadiusKm(locked, 100).requestedRadiusKm).toBe(100);
    expect(resolveEffectiveRadiusKm(locked).requestedRadiusKm).toBeNull();
  });
});
