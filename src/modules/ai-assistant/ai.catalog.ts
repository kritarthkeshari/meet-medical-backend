import prisma from '../../utils/prisma';
import logger from '../../utils/logger';

/**
 * The Docnity services the assistant may suggest. Each has a short ref (S1,
 * N4, L2) for the prompt, so the model never handles raw ids, and every ref it
 * returns is checked against this list: it cannot suggest a service that does
 * not exist or is switched off.
 *
 * kind matches the app's service links (/open-service/:kind/:id).
 */

export type ServiceKind = 'SPECIALITY' | 'NURSING' | 'LAB';

export interface CatalogService {
  ref: string;
  kind: ServiceKind;
  id: string;
  name: string;
  /** Doctor Consultation, Physiotherapy, Lab Test… */
  category: string;
  description?: string;
  price?: number;
  iconUrl?: string | null;
  /** Doctor consultations: a video consultation can be booked too. */
  video?: boolean;
}

export interface ServiceCard {
  kind: ServiceKind;
  id: string;
  name: string;
  category: string;
  reason: string;
  price?: number;
  iconUrl?: string | null;
  /** Doctor consultations: a video consultation can be booked too. */
  video?: boolean;
}

/** Specialities with at least one doctor taking video consultations; null if unknown. */
async function videoSpecialities(): Promise<Set<string> | null> {
  try {
    const rows = await prisma.doctorProfile.findMany({
      where: { consultationVideo: true, specialityId: { not: null } },
      select: { specialityId: true },
      distinct: ['specialityId'],
    });
    return new Set(rows.map((r) => r.specialityId!).filter(Boolean));
  } catch (error) {
    logger.warn(`[ai] Could not check video consultations: ${(error as Error).message}`);
    return null;
  }
}

const TTL_MS = 5 * 60_000;
const LIMIT_PER_KIND = 80;

const NURSING_CATEGORY: Record<string, string> = {
  QUICK: 'Home Nursing (quick visit)',
  LONG_TERM: 'Long-term Home Care',
  CARETAKER: 'Caretaker',
  PHYSIOTHERAPY: 'Physiotherapy at Home',
};

const short = (text?: string | null, max = 140) => {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t || undefined;
};

const num = (v: unknown): number | undefined => {
  const n = v == null ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
};

let cached: { at: number; items: CatalogService[] } | null = null;

export async function loadCatalog(force = false): Promise<CatalogService[]> {
  if (!force && cached && Date.now() - cached.at < TTL_MS) return cached.items;
  try {
    const [specialities, nursing, labs, video] = await Promise.all([
      prisma.speciality.findMany({
        where: { isActive: true },
        select: { id: true, name: true, description: true, tagline: true, iconUrl: true },
        orderBy: { name: 'asc' },
        take: LIMIT_PER_KIND,
      }),
      prisma.nursingService.findMany({
        where: { isActive: true },
        select: { id: true, name: true, type: true, description: true, basePrice: true, perDayPrice: true, iconUrl: true },
        orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
        take: LIMIT_PER_KIND,
      }),
      prisma.labTest.findMany({
        where: { isActive: true },
        select: { id: true, name: true, about: true, price: true, imageUrl: true, sampleType: true },
        orderBy: [{ isFeatured: 'desc' }, { name: 'asc' }],
        take: LIMIT_PER_KIND,
      }),
      videoSpecialities(),
    ]);
    const items: CatalogService[] = [
      ...specialities.map((s, i) => ({
        ref: `S${i + 1}`, kind: 'SPECIALITY' as const, id: s.id, name: s.name,
        category: 'Doctor Consultation', description: short(s.tagline || s.description), iconUrl: s.iconUrl,
        // Video is on by default for doctors, so assume it when the check fails.
        video: video ? video.has(s.id) : true,
      })),
      ...nursing.map((n, i) => ({
        ref: `N${i + 1}`, kind: 'NURSING' as const, id: n.id, name: n.name,
        category: NURSING_CATEGORY[n.type] ?? 'Home Care', description: short(n.description),
        price: num(n.basePrice) ?? num(n.perDayPrice), iconUrl: n.iconUrl,
      })),
      ...labs.map((l, i) => ({
        ref: `L${i + 1}`, kind: 'LAB' as const, id: l.id, name: l.name,
        category: 'Lab Test at Home', description: short(l.about), price: num(l.price), iconUrl: l.imageUrl,
      })),
    ];
    cached = { at: Date.now(), items };
    return items;
  } catch (error) {
    logger.error(`[ai] Could not load the service catalogue: ${(error as Error).message}`);
    return cached?.items ?? [];
  }
}

export function clearCatalogCache(): void {
  cached = null;
}

/** The catalogue as compact lines for the prompt. */
export function catalogForPrompt(items: CatalogService[]): string {
  if (!items.length) return '(no services are available right now)';
  return items
    .map((s) => `${s.ref} | ${s.category}${s.video ? ' (home visit or video call)' : ''} | ${s.name}${s.price ? ` | from ₹${s.price}` : ''}${s.description ? ` | ${s.description}` : ''}`)
    .join('\n');
}

/** Turns the model's picks into cards, dropping unknown refs and duplicates. */
export function resolveSuggestions(
  picks: { serviceRef?: string; reason?: string }[],
  items: CatalogService[],
  max = 3,
): ServiceCard[] {
  const byRef = new Map(items.map((s) => [s.ref.toUpperCase(), s]));
  const seen = new Set<string>();
  const cards: ServiceCard[] = [];
  for (const pick of picks) {
    const service = byRef.get(String(pick.serviceRef ?? '').trim().toUpperCase());
    if (!service || seen.has(service.id)) continue;
    seen.add(service.id);
    cards.push({
      kind: service.kind, id: service.id, name: service.name, category: service.category,
      reason: short(pick.reason, 160) ?? `Recommended for your concern`,
      ...(service.price ? { price: service.price } : {}),
      iconUrl: service.iconUrl ?? null,
      ...(service.video ? { video: true } : {}),
    });
    if (cards.length >= max) break;
  }
  return cards;
}

/** Speciality names that fit an urgent message, most specific first. */
const URGENT_SPECIALITIES: [RegExp, RegExp][] = [
  [/chest|heart|seene|chhati|chhaati|सीने|छाती/i, /cardio|heart/i],
  [/breath|saans|sans|सांस|साँस|asthma/i, /pulmo|chest|respir|lung/i],
  [/stroke|seizure|convulsion|daura|faint|unconscious|behosh|बेहोश|दौरा|लकवा|numbness|slurred/i, /neuro/i],
  [/burn|bleed|khoon|खून|snake/i, /general surg|surgeon/i],
];

/**
 * After urgent advice, the doctors a patient can follow up with once they are
 * safe: a matching specialist (or mental-health care for self-harm) and a
 * General Physician. At most two, only from the live catalogue.
 */
export function urgentFollowUpServices(
  kind: 'MEDICAL' | 'SELF_HARM',
  message: string,
  items: CatalogService[],
  reason: string,
): ServiceCard[] {
  const doctors = items.filter((s) => s.kind === 'SPECIALITY');
  const find = (re: RegExp) => doctors.find((s) => re.test(s.name));
  const picks: CatalogService[] = [];
  if (kind === 'SELF_HARM') {
    const mind = find(/psychiat|psycholog|mental|counsel/i);
    if (mind) picks.push(mind);
  } else {
    for (const [said, speciality] of URGENT_SPECIALITIES) {
      if (!said.test(message)) continue;
      const match = find(speciality);
      if (match) { picks.push(match); break; }
    }
  }
  const gp = find(/general physician|general medicine|physician/i);
  if (gp && !picks.includes(gp)) picks.push(gp);
  return resolveSuggestions(picks.slice(0, 2).map((s) => ({ serviceRef: s.ref, reason })), items, 2);
}

/** Pain in muscles, joints, back or neck: physiotherapy helps alongside a doctor. */
const MUSCLE_JOINT = /\b(body ?(pain|ache)|knee|back ?(pain|ache)|backache|neck|shoulder|joint|spine|spinal|sciatica|slip(ped)? disc|frozen shoulder|sprain|ligament|muscle|hip|ankle|wrist|elbow|arthritis|stiff\w*|posture|mobility|paralysis|stroke rehab|after (surgery|operation)|post[- ]?(surgery|op\w*)|kamar|ghutn\w*|jod\w* (me|mein) dard)\b|कमर|घुटन|जोड़ों|पीठ|गर्दन/i;

/** The physiotherapy that fits what was said best, by its name. */
const PHYSIO_FIT: [RegExp, RegExp][] = [
  [/stroke|paralysis|nerve|neuro|parkinson|lakwa|लकवा/i, /neuro/i],
  [/surgery|operation|post[- ]?op|replacement/i, /post[- ]?surgery|surgery/i],
  [/sport|gym|sprain|ligament|running|football|cricket|injur/i, /sport/i],
  [/./, /ortho/i],
];

export function mentionsMuscleOrJointPain(text: string): boolean {
  return MUSCLE_JOINT.test(text);
}

/**
 * For muscle, joint or back pain, makes sure a physiotherapy service is among
 * the suggestions (the model tends to offer only doctors). Adds the best fit
 * from the live catalogue as the second card, keeping at most [max].
 */
export function withPhysiotherapy(cards: ServiceCard[], text: string, items: CatalogService[], reason: string, max = 3): ServiceCard[] {
  if (!mentionsMuscleOrJointPain(text)) return cards;
  if (cards.some((c) => /physio/i.test(c.category) || /physio/i.test(c.name))) return cards;
  const physio = items.filter((s) => s.kind === 'NURSING' && /physio/i.test(s.category));
  if (!physio.length) return cards;
  let pick = physio[0];
  for (const [said, name] of PHYSIO_FIT) {
    if (!said.test(text)) continue;
    const found = physio.find((s) => name.test(s.name));
    if (found) { pick = found; break; }
  }
  const [card] = resolveSuggestions([{ serviceRef: pick.ref, reason }], items, 1);
  if (!card) return cards;
  return [...cards.slice(0, 1), card, ...cards.slice(1)].slice(0, max);
}
