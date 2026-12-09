import type { ChatInsights } from './ai.insights';
import type { PatientContext } from './ai.prompt';

/**
 * The intake check: before the assistant suggests a service it must know who
 * needs care, their age and the main problem. The prompt asks for this; this
 * file enforces it, so a reply that jumps to suggestions is sent back once
 * with the next question to ask instead.
 */

export type IntakeGap = 'WHO' | 'AGE' | 'PROBLEM';

/** What is still unknown, in the order it should be asked. */
export function intakeGaps(insights: ChatInsights, patient?: PatientContext): IntakeGap[] {
  const gaps: IntakeGap[] = [];
  const who = insights.forWhom && insights.forWhom !== 'UNKNOWN' ? insights.forWhom : undefined;
  if (!who) gaps.push('WHO');
  // The signed-in patient's own age counts when the care is for themself.
  const age = insights.patientAge ?? (who === 'SELF' ? patient?.age : undefined);
  if (age === undefined) gaps.push('AGE');
  const problem = insights.symptoms.length > 0 || insights.conditions.length > 0 || !!insights.summary?.trim();
  if (!problem) gaps.push('PROBLEM');
  return gaps;
}

/**
 * The patient asked to see options rather than answer questions, or asked
 * only what exists or what it costs: suggestions may go straight out.
 */
const SKIP = /\b(just|only)\s+(show|tell|list|give|book)|\b(show|list|tell)( me)?( all| the)?\s+(options|services|doctors|specialit\w*|nurses)|\bwhat (services|doctors|specialit\w*)\b|\bwhich (services|doctors|specialit\w*)\b|\b(skip|no questions|don'?t ask|without (any )?questions)\b|\b(price|prices|cost|charges?|fees?|rate|kitna|kitne)\b|\bsab (services|doctor)/i;

export function wantsToSkipIntake(message: string): boolean {
  return SKIP.test(message);
}

const ASK: Record<IntakeGap, string> = {
  WHO: 'who needs the care (the patient themself, or their mother, father, child, spouse or someone else)',
  AGE: 'the age of the person who needs care',
  PROBLEM: 'the main problem: their symptoms or the kind of help needed, and since when',
};

/** Added to the instructions when a reply suggested services too early. */
export function intakeNote(gaps: IntakeGap[]): string {
  const missing = gaps.map((g) => ASK[g]).join('; ');
  return `INTAKE CHECK (from Docnity, overrides the earlier reply): you were about to suggest services, but you do not yet know: ${missing}.
Do not suggest any service in this reply: suggestedServices must be [] and stage must be CLARIFYING.
Warmly acknowledge what the patient said in one short sentence, then ask ONLY this one question: ${ASK[gaps[0]]}. Give followUps with the likely answers to it.`;
}
