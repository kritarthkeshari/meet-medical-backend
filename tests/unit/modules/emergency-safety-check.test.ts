jest.mock('../../../src/modules/settings/settings.service', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
import SettingsService from '../../../src/modules/settings/settings.service';
import {
  EMERGENCY_SAFETY_CHECK_KEY,
  EmergencySafetyCheckService,
  EmergencySafetyRejectedError,
  defaultEmergencySafetyConfig,
  enforceEmergencySafetyOnBooking,
  evaluateEmergencySafety,
  isDoctorHomeVisit,
  sanitizeCustomSvg,
} from '../../../src/modules/settings/emergency-safety-check';

const homeVisitNotes = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ consultationMode: 'Home Visit', patientName: 'A', ...extra });

describe('Emergency Safety Check — server-side enforcement', () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    (SettingsService.get as jest.Mock).mockImplementation(async (key) => stored.get(key) ?? null);
    (SettingsService.set as jest.Mock).mockImplementation(async (key, value) => { stored.set(key, value); });
  });
  const save = (patch: Record<string, unknown>) =>
    stored.set(EMERGENCY_SAFETY_CHECK_KEY, JSON.stringify({ ...defaultEmergencySafetyConfig(), ...patch }));

  describe('evaluateEmergencySafety', () => {
    const config = defaultEmergencySafetyConfig();
    it('refuses "Yes" with the admin message', () => {
      expect(() => evaluateEmergencySafety(config, { answer: 'YES' })).toThrow(EmergencySafetyRejectedError);
      expect(() => evaluateEmergencySafety(config, { answer: 'yes' })).toThrow(config.yesMessage);
    });
    it('allows "No" and records it', () => {
      const now = new Date('2026-11-15T10:00:00Z');
      expect(evaluateEmergencySafety(config, { answer: 'NO' }, now)).toMatchObject({ answer: 'NO', checkedAt: now.toISOString() });
    });
    it('allows "Not sure" only once acknowledged, and records the notice', () => {
      expect(() => evaluateEmergencySafety(config, { answer: 'NOT_SURE' })).toThrow(EmergencySafetyRejectedError);
      expect(() => evaluateEmergencySafety(config, { answer: 'NOT_SURE', acknowledged: 'true' })).toThrow(EmergencySafetyRejectedError);
      expect(evaluateEmergencySafety(config, { answer: 'not sure', acknowledged: true })).toMatchObject({
        answer: 'NOT_SURE', acknowledged: true, acknowledgement: config.notSureMessage,
      });
    });
    it('refuses "Not sure" when the admin does not allow it', () => {
      expect(() => evaluateEmergencySafety({ ...config, allowNotSure: false }, { answer: 'NOT_SURE', acknowledged: true }))
        .toThrow(EmergencySafetyRejectedError);
    });
    it('rejects an unrecognised answer instead of treating it as "No"', () => {
      expect(() => evaluateEmergencySafety(config, { answer: 'MAYBE' })).toThrow(EmergencySafetyRejectedError);
    });
    it('lets older apps without an answer through unless an answer is required', () => {
      expect(evaluateEmergencySafety(config, undefined)).toBeNull();
      expect(() => evaluateEmergencySafety({ ...config, requireAnswer: true }, undefined)).toThrow(EmergencySafetyRejectedError);
    });
    it('does nothing when the check is disabled, even for "Yes"', () => {
      expect(evaluateEmergencySafety({ ...config, enabled: false }, { answer: 'YES' })).toBeNull();
    });
  });

  describe('enforceEmergencySafetyOnBooking (POST /bookings)', () => {
    it('rejects a doctor home visit answered "Yes"', async () => {
      await expect(enforceEmergencySafetyOnBooking({
        serviceType: 'DOCTOR_VISIT', notes: homeVisitNotes({ emergencySafety: { answer: 'YES' } }),
      })).rejects.toThrow(EmergencySafetyRejectedError);
    });
    it('allows "Yes" through when the admin disabled the check', async () => {
      save({ enabled: false });
      const notes = await enforceEmergencySafetyOnBooking({
        serviceType: 'DOCTOR_VISIT', notes: homeVisitNotes({ emergencySafety: { answer: 'YES' } }),
      });
      expect(JSON.parse(notes as string).emergencySafety).toBeUndefined();
    });
    it('replaces the client record with the server record for "Not sure"', async () => {
      const notes = await enforceEmergencySafetyOnBooking({
        serviceType: 'DOCTOR_VISIT',
        notes: homeVisitNotes({ emergencySafety: { answer: 'NOT_SURE', acknowledged: true, label: 'forged' } }),
      });
      const record = JSON.parse(notes as string).emergencySafety;
      expect(record).toMatchObject({ answer: 'NOT_SURE', acknowledged: true, label: 'Not sure about emergency symptoms' });
      expect(record.checkedAt).toEqual(expect.any(String));
    });
    it('ignores online sessions and other services', async () => {
      const online = JSON.stringify({ consultationMode: 'Online Session', emergencySafety: { answer: 'YES' } });
      await expect(enforceEmergencySafetyOnBooking({ serviceType: 'DOCTOR_VISIT', notes: online })).resolves.toBe(online);
      const nurse = homeVisitNotes({ emergencySafety: { answer: 'YES' } });
      await expect(enforceEmergencySafetyOnBooking({ serviceType: 'NURSE_VISIT', notes: nurse })).resolves.toBe(nurse);
    });
    it('treats plain-text doctor notes as a home visit when an answer is required', async () => {
      save({ requireAnswer: true });
      await expect(enforceEmergencySafetyOnBooking({ serviceType: 'DOCTOR_VISIT', notes: 'fever' })).rejects.toThrow(EmergencySafetyRejectedError);
    });
    it('identifies doctor home visits the way the booking service does', () => {
      expect(isDoctorHomeVisit('DOCTOR_VISIT', {})).toBe(true);
      expect(isDoctorHomeVisit('DOCTOR_VISIT', { consultationMode: 'VIDEO' })).toBe(false);
      expect(isDoctorHomeVisit('NURSE_VISIT', { consultationMode: 'Home Visit' })).toBe(false);
    });
  });

  describe('admin configuration', () => {
    it('falls back to the enabled defaults for missing or corrupt config', async () => {
      expect((await EmergencySafetyCheckService.get()).enabled).toBe(true);
      stored.set(EMERGENCY_SAFETY_CHECK_KEY, 'not json');
      expect(await EmergencySafetyCheckService.get()).toEqual(defaultEmergencySafetyConfig());
    });
    it('saves an edited, reordered symptom list', async () => {
      const config = defaultEmergencySafetyConfig();
      const symptoms = [config.symptoms[1], config.symptoms[0], { id: 'new', label: 'Very high fever with confusion', detail: '', icon: 'warning' as const }];
      await EmergencySafetyCheckService.save({ ...config, symptoms, allowNotSure: false });
      const saved = await EmergencySafetyCheckService.get();
      expect(saved.symptoms.map((s) => s.id)).toEqual(['breathing', 'chest_pain', 'new']);
      expect(saved.allowNotSure).toBe(false);
    });
    it('rejects an empty symptom list and duplicate IDs', async () => {
      const config = defaultEmergencySafetyConfig();
      await expect(EmergencySafetyCheckService.save({ ...config, symptoms: [] })).rejects.toThrow();
      await expect(EmergencySafetyCheckService.save({ ...config, symptoms: [config.symptoms[0], config.symptoms[0]] })).rejects.toThrow('unique');
    });
  });
  describe('custom SVG icons', () => {
    const lungs = '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" d="M6 20V7"/></svg>';
    it('accepts a plain icon and drops the root width/height', () => {
      const result = sanitizeCustomSvg('<?xml version="1.0"?><!-- c -->' + lungs);
      expect(result).toEqual({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" d="M6 20V7"/></svg>' });
    });
    it.each([
      ['<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>', 'scripts'],
      ['<svg viewBox="0 0 24 24" onload="x()"><path d="M0 0"/></svg>', 'event handlers'],
      ['<svg viewBox="0 0 24 24"><image href="https://x.test/a.png"/></svg>', 'images'],
      ['<svg viewBox="0 0 24 24"><a href="javascript:x"><path d="M0 0"/></a></svg>', 'javascript'],
      ['<svg viewBox="0 0 24 24"><foreignObject><div/></foreignObject></svg>', 'embedded HTML'],
      ['<svg viewBox="0 0 24 24"><path style="fill:url(https://x.test/a)"/></svg>', 'external resources'],
      ['<svg><path d="M0 0"/></svg>', 'viewBox'],
      ['<div>hi</div>', '<svg'],
      ['', 'Paste'],
    ])('rejects unsafe or broken SVG %#', (svg, message) => {
      const result = sanitizeCustomSvg(svg);
      expect('error' in result && result.error).toContain(message);
    });
    it('stores the cleaned SVG for a custom symptom and requires one', async () => {
      const config = defaultEmergencySafetyConfig();
      const custom = { id: 'custom1', label: 'Breathing', detail: '', icon: 'custom' as const, customSvg: lungs };
      const saved = await EmergencySafetyCheckService.save({ ...config, symptoms: [custom] });
      expect(saved.symptoms[0].customSvg).not.toContain('1em');
      await expect(EmergencySafetyCheckService.save({ ...config, symptoms: [{ ...custom, customSvg: '' }] })).rejects.toThrow('customSvg');
    });
    it('clears SVG code left on a symptom that uses a built-in icon', async () => {
      const config = defaultEmergencySafetyConfig();
      const saved = await EmergencySafetyCheckService.save({ ...config, symptoms: [{ ...config.symptoms[0], customSvg: lungs }] });
      expect(saved.symptoms[0].customSvg).toBe('');
    });
  });
});
