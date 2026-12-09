import { z } from 'zod';
import SettingsService from './settings.service';
import { BadRequestError } from '../../utils/errors';

/**
 * Emergency Safety Check for Doctor Home Visits.
 *
 * Before booking a home visit the patient says whether any emergency warning
 * sign is present right now. "Yes" means the patient needs a hospital, not a
 * home visit, so the booking is refused here, on the server, whatever the app
 * shows. "Not sure" may proceed (admin setting) once the patient acknowledges
 * that Docnity is not responsible for emergencies found during the visit.
 *
 * The admin edits everything shown on the screen; the config is one JSON value
 * in the AppConfig key/value table, like the service sliders.
 */
export const EMERGENCY_SAFETY_CHECK_KEY = 'EMERGENCY_SAFETY_CHECK';

export const SAFETY_ANSWERS = ['NO', 'YES', 'NOT_SURE'] as const;
export type SafetyAnswer = (typeof SAFETY_ANSWERS)[number];

/** Icon keys the app knows how to draw. Unknown keys fall back to a warning icon. */
export const SAFETY_SYMPTOM_ICONS = [
  'heart', 'lungs', 'brain', 'stroke', 'seizure', 'bleeding', 'allergy', 'injury', 'warning', 'custom',
] as const;

/** Largest custom SVG accepted, in characters. Icons are tiny; this is generous. */
export const MAX_CUSTOM_SVG = 20_000;

/**
 * Cleans an admin-pasted SVG icon, or explains why it cannot be used.
 *
 * The SVG is served publicly and drawn by the app (flutter_svg) and the admin
 * panel (as a CSS mask), neither of which runs scripts, but it is still held to
 * a plain-icon subset: one <svg> root with a viewBox, no scripts, event
 * handlers, embedded HTML, images or external links. The root's width/height
 * are dropped (iconify copies "1em", which the app cannot size) so the viewBox
 * decides the shape and the app decides the size.
 */
export function sanitizeCustomSvg(raw: string): { svg: string } | { error: string } {
  let svg = raw.trim()
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .trim();
  if (!svg) return { error: 'Paste the SVG code of the icon' };
  if (svg.length > MAX_CUSTOM_SVG) return { error: `The SVG is too large (max ${MAX_CUSTOM_SVG / 1000} KB). Use a simple icon.` };
  if (!/^<svg[\s>][\s\S]*<\/svg>$/i.test(svg)) return { error: 'The code must start with <svg and end with </svg>' };
  if ((svg.match(/<svg[\s>]/gi) ?? []).length !== 1) return { error: 'Paste a single icon (one <svg> element)' };
  const forbidden: [RegExp, string][] = [
    [/<script/i, 'scripts'],
    [/<foreignObject/i, 'embedded HTML'],
    [/<(image|img|iframe|object|embed|use)\b/i, 'images or linked content'],
    [/\son[a-z]+\s*=/i, 'event handlers'],
    [/javascript:/i, 'javascript: links'],
    [/(xlink:)?href\s*=\s*["']\s*(?!#)/i, 'external links'],
    [/url\(\s*["']?\s*(?!#)/i, 'external resources'],
    [/@import/i, 'imports'],
  ];
  for (const [pattern, what] of forbidden) {
    if (pattern.test(svg)) return { error: `The SVG contains ${what}, which are not allowed. Copy a plain icon.` };
  }
  const open = svg.match(/^<svg\b[^>]*>/i)![0];
  if (!/\sviewBox\s*=/i.test(open)) return { error: 'The SVG needs a viewBox (copy it as SVG from Iconify / icones.js.org)' };
  const cleanedOpen = open.replace(/\s(width|height)\s*=\s*("[^"]*"|'[^']*')/gi, '');
  svg = cleanedOpen + svg.slice(open.length);
  return { svg };
}

const text = (max: number) => z.string().trim().min(1).max(max);

export const safetySymptomSchema = z.object({
  id: z.string().trim().min(1).max(60),
  label: text(120),
  detail: z.string().trim().max(160).default(''),
  icon: z.enum(SAFETY_SYMPTOM_ICONS).default('warning'),
  /** SVG code, used when icon is "custom". */
  customSvg: z.string().max(MAX_CUSTOM_SVG * 2).default(''),
}).strict().transform((symptom, ctx) => {
  if (symptom.icon !== 'custom') return { ...symptom, customSvg: '' };
  const result = sanitizeCustomSvg(symptom.customSvg);
  if ('error' in result) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['customSvg'], message: result.error });
    return z.NEVER;
  }
  return { ...symptom, customSvg: result.svg };
});

export const emergencySafetyConfigSchema = z.object({
  enabled: z.boolean(),
  title: text(80),
  intro: text(300),
  symptomsHeading: text(200),
  symptoms: z.array(safetySymptomSchema).min(1).max(20),
  importantNote: text(400),
  question: text(200),
  yesTitle: text(80),
  yesMessage: text(600),
  notSureTitle: text(80),
  notSureMessage: text(600),
  /** When false, "Not sure" is treated like "Yes" and the booking is refused. */
  allowNotSure: z.boolean(),
  /**
   * When true, a home-visit booking with no answer at all is refused. Off by
   * default so older app builds (which never send an answer) keep working.
   */
  requireAnswer: z.boolean().default(false),
}).strict().superRefine((config, ctx) => {
  const ids = config.symptoms.map((s) => s.id);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['symptoms'], message: 'Symptom IDs must be unique' });
  }
});

export type EmergencySafetyConfig = z.infer<typeof emergencySafetyConfigSchema>;

export function defaultEmergencySafetyConfig(): EmergencySafetyConfig {
  return {
    enabled: true,
    title: 'Emergency Safety Check',
    intro: 'Please review the following emergency warning signs before continuing your booking.',
    symptomsHeading: 'Seek immediate medical care if the patient is experiencing any of these symptoms:',
    symptoms: [
      { id: 'chest_pain', label: 'Severe chest pain or pressure', detail: '', icon: 'heart', customSvg: '' },
      { id: 'breathing', label: 'Severe difficulty breathing or gasping', detail: '', icon: 'lungs', customSvg: '' },
      { id: 'unconscious', label: 'Unconsciousness or not responding', detail: '', icon: 'brain', customSvg: '' },
      { id: 'stroke', label: 'Sudden face drooping, arm weakness or speech difficulty', detail: '(possible stroke)', icon: 'stroke', customSvg: '' },
      { id: 'seizure', label: 'Ongoing seizure (fits)', detail: '', icon: 'seizure', customSvg: '' },
      { id: 'bleeding', label: 'Severe or uncontrolled bleeding', detail: '', icon: 'bleeding', customSvg: '' },
      { id: 'allergy', label: 'Severe allergic reaction', detail: '(swelling of face/tongue, breathing difficulty)', icon: 'allergy', customSvg: '' },
      { id: 'collapse', label: 'Sudden collapse or major injury', detail: '(e.g. fall, accident)', icon: 'injury', customSvg: '' },
    ],
    importantNote: 'If any of these symptoms are present, it may be a medical emergency. Do not wait for a home visit.',
    question: 'Is the patient experiencing any of the above symptoms right now?',
    yesTitle: 'Please go to the nearest hospital',
    yesMessage: 'These symptoms may be a medical emergency. Please go to the nearest hospital or call emergency services as soon as possible. A home visit is not suitable right now.',
    notSureTitle: 'Please read before continuing',
    notSureMessage: 'Docnity is not responsible for emergency conditions found during the visit. If anything seems serious, please head to the nearest hospital immediately instead of waiting for the doctor.',
    allowNotSure: true,
    requireAnswer: false,
  };
}

export function parseEmergencySafetyConfig(input: unknown): EmergencySafetyConfig {
  const result = emergencySafetyConfigSchema.safeParse(input);
  if (!result.success) {
    throw new BadRequestError(result.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; '));
  }
  return result.data;
}

export class EmergencySafetyCheckService {
  static async get(): Promise<EmergencySafetyConfig> {
    let stored: string | null;
    try {
      stored = await SettingsService.get(EMERGENCY_SAFETY_CHECK_KEY);
    } catch {
      // Unreadable settings must not switch the check off: use the defaults.
      return defaultEmergencySafetyConfig();
    }
    if (stored === null) return defaultEmergencySafetyConfig();
    try {
      return emergencySafetyConfigSchema.parse(JSON.parse(stored));
    } catch {
      // A corrupt value must never switch a safety check off: fall back to defaults.
      return defaultEmergencySafetyConfig();
    }
  }

  static async save(input: unknown): Promise<EmergencySafetyConfig> {
    const config = parseEmergencySafetyConfig(input);
    await SettingsService.set(EMERGENCY_SAFETY_CHECK_KEY, JSON.stringify(config));
    return config;
  }
}

/** What the client sends: `{ answer, acknowledged }`. Anything else is ignored. */
export type SafetySubmission = { answer?: unknown; acknowledged?: unknown } | null | undefined;

/** What is stored on the booking (notes.emergencySafety) for the provider to see. */
export type SafetyRecord = {
  answer: SafetyAnswer;
  label: string;
  acknowledged: boolean;
  acknowledgement?: string;
  checkedAt: string;
};

const ANSWER_LABELS: Record<SafetyAnswer, string> = {
  NO: 'No emergency symptoms',
  YES: 'Emergency symptoms present',
  NOT_SURE: 'Not sure about emergency symptoms',
};

export class EmergencySafetyRejectedError extends BadRequestError {
  readonly code = 'EMERGENCY_SAFETY_BLOCKED';
}

function normaliseAnswer(raw: unknown): SafetyAnswer | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  return (SAFETY_ANSWERS as readonly string[]).includes(value) ? (value as SafetyAnswer) : null;
}

/**
 * Pure decision: may this home-visit booking go ahead, and what goes on it?
 * Returns null when the check does not apply (disabled, or no answer and the
 * admin has not made one mandatory). Throws when the booking must be refused.
 */
export function evaluateEmergencySafety(
  config: EmergencySafetyConfig,
  submission: SafetySubmission,
  now: Date = new Date(),
): SafetyRecord | null {
  if (!config.enabled) return null;
  const answer = normaliseAnswer(submission?.answer);
  if (!answer) {
    if (submission?.answer !== undefined && submission?.answer !== null) {
      throw new EmergencySafetyRejectedError('Please answer the emergency safety check again.');
    }
    if (config.requireAnswer) {
      throw new EmergencySafetyRejectedError('Please complete the emergency safety check before booking. Update the app if you do not see it.');
    }
    return null;
  }
  if (answer === 'YES') throw new EmergencySafetyRejectedError(config.yesMessage);
  const acknowledged = submission?.acknowledged === true;
  if (answer === 'NOT_SURE') {
    if (!config.allowNotSure) throw new EmergencySafetyRejectedError(config.yesMessage);
    if (!acknowledged) {
      throw new EmergencySafetyRejectedError('Please read and acknowledge the emergency safety notice before booking.');
    }
    return {
      answer, label: ANSWER_LABELS[answer], acknowledged: true,
      acknowledgement: config.notSureMessage, checkedAt: now.toISOString(),
    };
  }
  return { answer, label: ANSWER_LABELS[answer], acknowledged, checkedAt: now.toISOString() };
}

/** True for a doctor booking that is a home visit (not an online session). */
export function isDoctorHomeVisit(serviceType: unknown, notes: Record<string, unknown>): boolean {
  if (serviceType !== 'DOCTOR_VISIT') return false;
  return !['Online Session', 'Online', 'VIDEO'].includes(String(notes.consultationMode ?? ''));
}

/**
 * Applies the check to a POST /bookings payload. Returns the notes string to
 * store (with the server's record replacing whatever the client sent), or the
 * original notes when the check does not apply.
 */
export async function enforceEmergencySafetyOnBooking(data: { serviceType?: unknown; notes?: unknown }): Promise<unknown> {
  if (typeof data.notes !== 'string' || !data.notes.trim().startsWith('{')) {
    // Legacy plain-text notes carry no answer.
    if (data.serviceType === 'DOCTOR_VISIT') {
      const config = await EmergencySafetyCheckService.get();
      evaluateEmergencySafety(config, undefined);
    }
    return data.notes;
  }
  let notes: Record<string, unknown>;
  try {
    const parsed = JSON.parse(data.notes);
    notes = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    // The booking service reads unparsable doctor notes as a home visit too.
    if (data.serviceType === 'DOCTOR_VISIT') evaluateEmergencySafety(await EmergencySafetyCheckService.get(), undefined);
    return data.notes;
  }
  if (!isDoctorHomeVisit(data.serviceType, notes)) return data.notes;
  const config = await EmergencySafetyCheckService.get();
  const record = evaluateEmergencySafety(config, notes.emergencySafety as SafetySubmission);
  if (record) notes.emergencySafety = record;
  else delete notes.emergencySafety;
  return JSON.stringify(notes);
}
