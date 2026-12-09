import { LeadTrigger, ServiceType } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { raiseLead } from '../crm/lead-capture.service';
import type { ServiceCard } from './ai.catalog';

/**
 * What a patient told Docnity AI, kept on the conversation for the care team
 * and turned into a CRM lead when the assistant suggests a service.
 *
 * The model fills these only from what the patient said (the prompt forbids
 * guessing); this file cleans and merges them.
 */

export const SEVERITIES = ['MILD', 'MODERATE', 'SEVERE', 'UNKNOWN'] as const;
export const FOR_WHOM = ['SELF', 'CHILD', 'PARENT', 'SPOUSE', 'OTHER', 'UNKNOWN'] as const;

export interface ChatInsights {
  symptoms: string[];
  conditions: string[];
  duration?: string;
  severity?: (typeof SEVERITIES)[number];
  forWhom?: (typeof FOR_WHOM)[number];
  patientAge?: number;
  patientGender?: string;
  city?: string;
  address?: string;
  preferredTime?: string;
  summary?: string;
  /** Docnity services suggested so far (names). */
  interestedServices: string[];
}

export const INSIGHTS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    symptoms: { type: 'ARRAY', items: { type: 'STRING' } },
    conditions: { type: 'ARRAY', items: { type: 'STRING' } },
    duration: { type: 'STRING' },
    severity: { type: 'STRING', enum: [...SEVERITIES] },
    forWhom: { type: 'STRING', enum: [...FOR_WHOM] },
    patientAge: { type: 'INTEGER' },
    patientGender: { type: 'STRING' },
    city: { type: 'STRING' },
    address: { type: 'STRING' },
    preferredTime: { type: 'STRING' },
    summary: { type: 'STRING' },
  },
} as const;

export const INSIGHTS_RULES = `- insights: facts the PATIENT stated anywhere in this conversation, for Docnity's care team. Never guess or infer. Leave a field out when it was not said. ALWAYS write insights in English (translate from the patient's language), whatever language the reply is in; keep place names as the patient wrote them.
  symptoms / conditions: short plain names ("fever", "knee pain", "diabetes"). duration: as said ("3 days"). severity: MILD, MODERATE or SEVERE only if clear from what they said, else UNKNOWN. forWhom: who the care is for. patientAge / patientGender: of the person who needs care, only if stated. city: town or area; address: only if they gave an address. preferredTime: when they want care, if said. summary: one neutral sentence of the concern (no diagnosis).`;

const text = (v: unknown, max = 120): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.replace(/\s+/g, ' ').trim();
  return t && !/^(unknown|none|n\/a|not (stated|mentioned|provided))$/i.test(t) ? t.slice(0, max) : undefined;
};

const list = (v: unknown, max = 12): string[] => {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const t = text(item, 60)?.toLowerCase();
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, max);
};

/** Cleans the model's insights object. */
export function parseInsights(raw: unknown): ChatInsights {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const age = Number(r.patientAge);
  const severity = SEVERITIES.includes(r.severity as never) ? (r.severity as ChatInsights['severity']) : undefined;
  const forWhom = FOR_WHOM.includes(r.forWhom as never) ? (r.forWhom as ChatInsights['forWhom']) : undefined;
  return {
    symptoms: list(r.symptoms),
    conditions: list(r.conditions),
    duration: text(r.duration, 60),
    severity: severity === 'UNKNOWN' ? undefined : severity,
    forWhom: forWhom === 'UNKNOWN' ? undefined : forWhom,
    patientAge: Number.isInteger(age) && age >= 0 && age < 130 ? age : undefined,
    patientGender: text(r.patientGender, 20),
    city: text(r.city, 80),
    address: text(r.address, 300),
    preferredTime: text(r.preferredTime, 80),
    summary: text(r.summary, 300),
    interestedServices: [],
  };
}

/** Merges new facts into what the conversation already knew: lists union, newer values win. */
export function mergeInsights(previous: unknown, next: ChatInsights, services: ServiceCard[] = []): ChatInsights {
  const prev = parseInsights(previous);
  const prevServices = Array.isArray((previous as ChatInsights | null)?.interestedServices)
    ? ((previous as ChatInsights).interestedServices).filter((s) => typeof s === 'string')
    : [];
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])].slice(0, 12);
  const pick = <K extends keyof ChatInsights>(k: K) => (next[k] ?? prev[k]) as ChatInsights[K];
  return {
    symptoms: union(prev.symptoms, next.symptoms),
    conditions: union(prev.conditions, next.conditions),
    duration: pick('duration'),
    severity: pick('severity'),
    forWhom: pick('forWhom'),
    patientAge: pick('patientAge'),
    patientGender: pick('patientGender'),
    city: pick('city'),
    address: pick('address'),
    preferredTime: pick('preferredTime'),
    summary: pick('summary'),
    interestedServices: union(prevServices, services.map((s) => s.name)),
  };
}

/** Removes empty fields before storing. */
export function compactInsights(i: ChatInsights): Record<string, unknown> {
  return Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0)));
}

/** The CRM service type for a suggested service. */
export function serviceTypeFor(card: ServiceCard): ServiceType {
  if (card.kind === 'LAB') return ServiceType.LAB_TEST;
  if (card.kind === 'SPECIALITY') return ServiceType.DOCTOR_VISIT;
  const c = `${card.category} ${card.name}`.toLowerCase();
  if (c.includes('physio')) return ServiceType.PHYSIOTHERAPY;
  if (c.includes('caretaker') || c.includes('attendant') || c.includes('long-term')) return ServiceType.CARETAKER;
  if (c.includes('injection')) return ServiceType.INJECTION;
  return ServiceType.NURSE_VISIT;
}

/**
 * Raises (or folds into the open) CRM lead for the first suggested service.
 * Runs after the reply is sent; a failure is logged and never reaches the patient.
 */
export async function raiseChatLead(input: {
  userId: string;
  conversationId: string;
  service: ServiceCard;
  insights: ChatInsights;
}): Promise<string | null> {
  const { service, insights } = input;
  const concern = [...insights.symptoms, ...insights.conditions].slice(0, 4).join(', ');
  const result = await raiseLead({
    userId: input.userId,
    trigger: LeadTrigger.AI_CHAT,
    serviceType: serviceTypeFor(service),
    serviceLabel: service.name,
    estimatedValue: service.price ?? null,
    city: insights.city ?? null,
    address: insights.address ?? null,
    details: {
      source: 'ai_chat',
      conversationId: input.conversationId,
      serviceId: service.id,
      ...compactInsights({ ...insights, interestedServices: insights.interestedServices }),
    },
    summary: `Asked Docnity AI${concern ? ` about ${concern}` : ''}; it suggested ${service.name}.${insights.severity === 'SEVERE' ? ' Described as severe.' : ''}`,
  });
  if (!result) return null;
  await prisma.aiConversation.update({ where: { id: input.conversationId }, data: { leadId: result.lead.id } }).catch(() => undefined);
  logger.info(`[ai] ${result.created ? 'Raised' : 'Updated'} lead ${result.lead.id} from conversation ${input.conversationId}`);
  return result.lead.id;
}
