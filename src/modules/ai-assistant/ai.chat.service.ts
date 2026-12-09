import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { AppError, NotFoundError } from '../../utils/errors';
import { gemini, GeminiClient, GeminiError, type GeminiContent } from './gemini.client';
import {
  detectEmergency, emergencyReply, isOutOfScope, outOfScopeReply, sanitizeMessage, urgentConcern,
} from './ai.guardrails';
import { assistantAskedQuestion, matchSmallTalk } from './ai.smalltalk';
import { DEVELOPER_REPLY, isDeveloperQuestion } from './ai.developer';
import { detectLanguage, LANGUAGE_NAME, type Lang } from './ai.language';
import { catalogForPrompt, loadCatalog, resolveSuggestions, urgentFollowUpServices, withPhysiotherapy, type CatalogService, type ServiceCard } from './ai.catalog';
import { buildSystemPrompt, parseModelReply, RESPONSE_SCHEMA, type PatientContext, type Stage } from './ai.prompt';
import { DEFAULT_ASSISTANT_NAME, getSettings, type AiSettings } from './ai.settings';
import { compactInsights, mergeInsights, parseInsights, raiseChatLead, type ChatInsights } from './ai.insights';
import { intakeGaps, intakeNote, wantsToSkipIntake } from './ai.intake';
import { vectorStore } from './ai.store';
import type { SearchHit, VectorStore } from './ai.vector-store';

/**
 * The patient chat: guardrails → retrieval → Gemini → validated reply.
 *
 * The server keeps the conversation; the app sends only the new message and
 * the conversation id, so a client cannot rewrite what the assistant said.
 */

const HISTORY_MESSAGES = 12;
/** Parts of the conversation-rules PDFs offered with every message. */
const PLAYBOOK_CHUNKS = 3;

export class AiUnavailableError extends AppError {
  constructor(message: string, public readonly reason: string) {
    super(message, 503);
  }
}

export class AiLimitError extends AppError {
  readonly code = 'AI_DAILY_LIMIT';
  constructor(message: string) {
    super(message, 429);
  }
}

export interface ChatSource {
  documentId: string;
  title: string;
  page: number | null;
}

export interface ChatReply {
  conversationId: string | null;
  messageId: string | null;
  reply: string;
  stage: Stage;
  followUps: string[];
  services: ServiceCard[];
  sources: ChatSource[];
  title?: string;
  /** False when no Docnity document matched, so the answer is general knowledge. */
  grounded: boolean;
  /** Shown under the reply when it is not grounded in Docnity's documents. */
  caution?: string;
  /** True when this is a stored answer returned for a repeated send. */
  replayed?: boolean;
}

/** What the model extracted with a reply (kept off the patient's response). */
interface ReplyExtras {
  insights?: ChatInsights;
}

export interface HistoryTurn {
  role: 'USER' | 'ASSISTANT';
  content: string;
}

interface Deps {
  client?: GeminiClient;
  store?: Pick<VectorStore, 'search'> & Partial<Pick<VectorStore, 'hasKnowledge' | 'searchPlaybook'>>;
  catalog?: () => Promise<CatalogService[]>;
  settings?: () => Promise<AiSettings>;
}

const UNAVAILABLE = "Docnity AI can't answer right now. You can still use the app guide, or book a General Physician if you're unwell.";

export function ageFrom(dob: Date | null | undefined, now = new Date()): number | undefined {
  if (!dob) return undefined;
  let age = now.getFullYear() - dob.getFullYear();
  const m = now.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < dob.getDate())) age--;
  return age >= 0 && age < 130 ? age : undefined;
}

/** The text used to retrieve knowledge: the new message plus recent patient context. */
export function retrievalQuery(message: string, history: HistoryTurn[]): string {
  const recent = history.filter((h) => h.role === 'USER').slice(-2).map((h) => h.content);
  return [...recent, message].join('\n').slice(-1500);
}

/** Why physiotherapy was added to the suggestions. */
const PHYSIO_REASON = {
  en: 'Physiotherapy at home helps ease pain and restore movement',
  hi: 'घर पर फ़िज़ियोथेरेपी दर्द कम करने और चलने-फिरने में मदद करती है',
  hinglish: 'Ghar par physiotherapy dard kam karne aur movement wapas laane mein madad karti hai',
} as const;

/** Replaces the built-in name in a fixed reply with the admin's. */
export function withName(text: string, name?: string): string {
  const n = name?.trim();
  return n && n !== DEFAULT_ASSISTANT_NAME ? text.split(DEFAULT_ASSISTANT_NAME).join(n) : text;
}

/** The daily-limit message in the patient's language. */
export function limitMessage(limit: number, lang: Lang): string {
  if (lang === 'hi') return `आज के ${limit} Docnity AI जवाब पूरे हो गए हैं। आप अब भी ऐप इस्तेमाल करने के बारे में पूछ सकते हैं, या तुरंत मदद चाहिए तो जनरल फ़िज़िशियन बुक करें। कृपया कल फिर कोशिश करें।`;
  if (lang === 'hinglish') return `Aaj ke ${limit} Docnity AI jawab poore ho gaye hain. Aap ab bhi app use karne ke baare mein pooch sakte hain, ya turant madad chahiye to General Physician book karein. Kal phir try karein.`;
  return `You've used today's ${limit} Docnity AI answers. You can still ask me how to use the app, or book a General Physician if you need help now. Please try again tomorrow.`;
}

export class ChatService {
  private readonly client: GeminiClient;
  private readonly store: Pick<VectorStore, 'search'> & Partial<Pick<VectorStore, 'hasKnowledge' | 'searchPlaybook'>>;
  private readonly catalog: () => Promise<CatalogService[]>;
  private readonly settings: () => Promise<AiSettings>;

  constructor(deps: Deps = {}) {
    this.client = deps.client ?? gemini;
    this.store = deps.store ?? vectorStore;
    this.catalog = deps.catalog ?? (() => loadCatalog());
    this.settings = deps.settings ?? getSettings;
  }

  async status() {
    const settings = await this.settings();
    return { enabled: settings.enabled && this.client.configured };
  }

  /**
   * Answers one message. Without a userId nothing is stored and `history`
   * supplies the context (the admin playground).
   */
  /** Sends in progress, so a retry while the first is still answering waits for it. */
  private readonly inFlight = new Map<string, Promise<ChatReply>>();

  async reply(input: {
    userId?: string;
    message: string;
    conversationId?: string;
    history?: HistoryTurn[];
    patient?: PatientContext;
    /** The app's id for this message; a repeat returns the stored answer. */
    clientMessageId?: string;
  }): Promise<ChatReply> {
    if (!input.userId || !input.clientMessageId) return this.answer(input);
    const key = `${input.userId}:${input.clientMessageId}`;
    const stored = await this.storedReply(input.userId, input.clientMessageId);
    if (stored) return stored;
    const running = this.inFlight.get(key);
    if (running) return running;
    const work = this.answer(input).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    try {
      return await work;
    } catch (error) {
      // Two servers took the same send at once: the other stored it first.
      if ((error as { code?: string }).code === 'P2002') {
        const again = await this.storedReply(input.userId, input.clientMessageId);
        if (again) return again;
      }
      throw error;
    }
  }

  /** The answer already given to this message, without asking Gemini again. */
  private async storedReply(userId: string, clientMessageId: string): Promise<ChatReply | null> {
    const asked = await prisma.aiMessage.findFirst({
      where: { clientMessageId, conversation: { userId } },
      select: { id: true, conversationId: true, conversation: { select: { title: true } } },
    });
    if (!asked) return null;
    const answer = await prisma.aiMessage.findFirst({ where: { replyToId: asked.id, role: 'ASSISTANT' } });
    if (!answer) return null;
    return {
      ...toReply(answer),
      conversationId: asked.conversationId,
      title: asked.conversation.title ?? undefined,
      replayed: true,
    };
  }

  private async answer(input: {
    userId?: string;
    message: string;
    conversationId?: string;
    history?: HistoryTurn[];
    patient?: PatientContext;
    clientMessageId?: string;
  }): Promise<ChatReply> {
    const settings = await this.settings();
    if (!settings.enabled) throw new AiUnavailableError('Docnity AI is turned off.', 'DISABLED');
    if (!this.client.configured) throw new AiUnavailableError(UNAVAILABLE, 'NOT_CONFIGURED');

    const message = sanitizeMessage(input.message);
    const persist = !!input.userId;
    let conversationId = input.conversationId ?? null;
    let history: HistoryTurn[] = input.history?.slice(-HISTORY_MESSAGES) ?? [];
    let patient = input.patient;
    let knownInsights: unknown = null;
    const finish = (reply: Omit<ChatReply, 'conversationId' | 'messageId'>, meta?: FinishMeta, extras?: ReplyExtras) =>
      this.finish({ userId: input.userId, conversationId, message, clientMessageId: input.clientMessageId, settings, knownInsights }, reply, meta, extras);

    if (persist) {
      if (conversationId) {
        const conversation = await prisma.aiConversation.findFirst({ where: { id: conversationId, userId: input.userId }, select: { id: true, insights: true } });
        if (!conversation) throw new NotFoundError('Conversation not found.');
        knownInsights = conversation.insights;
        const rows = await prisma.aiMessage.findMany({
          where: { conversationId },
          orderBy: { createdAt: 'desc' },
          take: HISTORY_MESSAGES,
          select: { role: true, content: true, suggestions: true },
        });
        history = rows.reverse().map((r) => ({
          role: r.role === 'USER' ? 'USER' : 'ASSISTANT',
          content: r.role !== 'USER' && Array.isArray(r.suggestions) && r.suggestions.length
            ? `${r.content}\n[Services offered: ${(r.suggestions as { name?: string }[]).map((s) => s.name).join(', ')}]`
            : r.content,
        }));
      }
      patient = patient ?? await this.patientContext(input.userId!);
    }

    // Replies, free or from Gemini, come back in the patient's language.
    const lang = detectLanguage(message);

    // 1. Decisions that never depend on the model.
    const emergency = detectEmergency(message);
    if (emergency) {
      // Urgent advice first; then, for anyone who still wants care for this
      // concern once safe, a matching doctor to follow up with.
      const concern = urgentConcern(lang);
      const catalog = await this.catalog().catch(() => [] as CatalogService[]);
      const services = urgentFollowUpServices(emergency, message, catalog, concern.reason);
      return finish({
        reply: services.length ? `${emergencyReply(emergency, lang)}\n\n${concern.line}` : emergencyReply(emergency, lang),
        stage: 'EMERGENCY', followUps: [], services, sources: [],
        title: 'Urgent help', grounded: true,
      });
    }
    // Fixed developer credit, in code rather than the knowledge base.
    if (isDeveloperQuestion(message)) {
      return finish({
        reply: DEVELOPER_REPLY, stage: 'INFO', followUps: [], services: [], sources: [],
        title: 'About Docnity', grounded: true,
      });
    }
    // An answer to the assistant's own question is never out of scope.
    if (isOutOfScope(message, { awaitingAnswer: assistantAskedQuestion(history) })) {
      return finish({
        ...outOfScopeReply(lang), stage: 'OUT_OF_SCOPE', services: [], sources: [], grounded: true,
      });
    }
    // Greetings, thanks and "what is Docnity" cost no Gemini call.
    const smallTalk = matchSmallTalk(message, { awaitingAnswer: assistantAskedQuestion(history) });
    if (smallTalk) {
      return finish({
        reply: smallTalk.reply, stage: 'INFO', followUps: smallTalk.followUps, services: [], sources: [],
        title: smallTalk.kind === 'ABOUT_DOCNITY' ? 'About Docnity' : 'Hello', grounded: true,
      });
    }

    // Only answers that need Gemini count towards the daily limit.
    if (persist) await this.enforceDailyLimit(input.userId!, settings.dailyLimit, lang);

    // 2. Retrieval, 3. generation.
    const started = Date.now();
    try {
      const catalog = await this.catalog();
      let knowledge: SearchHit[] = [];
      let playbook: SearchHit[] = [];
      try {
        // No indexed documents: skip the embedding call altogether.
        if (await (this.store.hasKnowledge?.() ?? Promise.resolve(true))) {
          const [query] = await this.client.embed([retrievalQuery(message, history)], 'RETRIEVAL_QUERY');
          [knowledge, playbook] = await Promise.all([
            this.store.search(query, settings.topK, settings.minScore),
            // Docnity's conversation rules (e.g. the booking-flow PDF) steer
            // every chat, so their closest parts are always included.
            this.store.searchPlaybook?.(query, PLAYBOOK_CHUNKS).catch(() => []) ?? Promise.resolve([]),
          ]);
          const rules = new Set(playbook.map((h) => h.chunkId));
          knowledge = knowledge.filter((h) => !rules.has(h.chunkId));
        }
      } catch (error) {
        // Without retrieval the assistant still answers from general knowledge,
        // unless Gemini itself is unusable (then generation fails too).
        if (error instanceof GeminiError && (error.code === 'BILLING' || error.code === 'NOT_CONFIGURED')) throw error;
        logger.warn(`[ai] Retrieval skipped: ${(error as Error).message}`);
      }

      const system = buildSystemPrompt({
        catalog: catalogForPrompt(catalog),
        knowledge,
        playbook,
        patient,
        extraInstructions: settings.extraInstructions,
        language: LANGUAGE_NAME[lang],
        assistantName: settings.assistantName,
        assistantTurns: history.filter((h) => h.role === 'ASSISTANT').length,
      });
      const contents: GeminiContent[] = [
        ...history.map((h): GeminiContent => ({ role: h.role === 'USER' ? 'user' : 'model', parts: [{ text: h.content }] })),
        { role: 'user', parts: [{ text: message }] },
      ];
      const ask = (temperature: number, extra?: string) => this.client.generate({
        system: extra ? `${system}\n\n${extra}` : system,
        contents, responseSchema: RESPONSE_SCHEMA as unknown as Record<string, unknown>, temperature, maxOutputTokens: 8192,
      });
      let result = await ask(0.4);
      let parsed = parseModelReply(result.text, knowledge.length, lang);
      if (parsed.failed) {
        // Nothing usable (often a reply that ran on until the token limit,
        // most often in Devanagari): ask once more, cooler, before apologising.
        logger.warn(`[ai] Unusable reply from ${result.model} (${result.finishReason ?? 'unknown'}, ${result.tokensOut ?? '?'} tokens); retrying`);
        const again = await ask(0.1);
        const reparsed = parseModelReply(again.text, knowledge.length, lang);
        if (!reparsed.failed) { result = again; parsed = reparsed; }
      }
      // The intake check: no services until we know who needs care, their age
      // and the main problem (unless the patient asked just to see options).
      if (parsed.picks.length && parsed.stage !== 'EMERGENCY' && !wantsToSkipIntake(message)) {
        const known = mergeInsights(knownInsights, parseInsights(parsed.insights));
        const gaps = intakeGaps(known, patient);
        if (gaps.length) {
          logger.info(`[ai] Intake not done (${gaps.join(', ')}): asking before suggesting`);
          const again = await ask(0.3, intakeNote(gaps));
          const reparsed = parseModelReply(again.text, knowledge.length, lang);
          if (!reparsed.failed) {
            result = again;
            parsed = reparsed;
          }
          // Whatever came back, no cards until the intake is done.
          parsed = { ...parsed, picks: [], stage: parsed.stage === 'SUGGESTING' ? 'CLARIFYING' : parsed.stage };
        }
      }
      const sources = parsed.usedSources
        .map((n) => knowledge[n - 1])
        .filter(Boolean)
        .filter((h, i, all) => all.findIndex((o) => o.documentId === h.documentId && o.page === h.page) === i)
        .map((h) => ({ documentId: h.documentId, title: h.title, page: h.page }));

      const grounded = knowledge.length > 0;
      // The note is for health answers only: questions about Docnity itself
      // are answered from the catalogue and need no medical caution.
      const health = parsed.topic === 'HEALTH'
        && (parsed.stage === 'CLARIFYING' || parsed.stage === 'SUGGESTING' || parsed.stage === 'INFO');
      const caution = !grounded && health && settings.cautionEnabled ? settings.cautionMessage : undefined;
      return finish({
        reply: parsed.reply,
        stage: parsed.stage,
        followUps: parsed.followUps,
        services: parsed.picks.length && (parsed.stage === 'SUGGESTING' || message.startsWith('Symptom check:'))
          // Muscle, joint or back pain: physiotherapy at home alongside the doctor.
          ? withPhysiotherapy(resolveSuggestions(parsed.picks, catalog), retrievalQuery(message, history), catalog, PHYSIO_REASON[lang === 'hi' ? 'hi' : lang === 'hinglish' ? 'hinglish' : 'en'])
          : resolveSuggestions(parsed.picks, catalog),
        sources,
        title: parsed.title,
        grounded,
        ...(caution ? { caution } : {}),
      }, { model: result.model, tokensIn: result.tokensIn, tokensOut: result.tokensOut, latencyMs: Date.now() - started },
      { insights: parseInsights(parsed.insights) });
    } catch (error) {
      if (error instanceof GeminiError) {
        logger.error(`[ai] Gemini ${error.code}: ${error.message}`);
        if (error.code === 'RATE_LIMIT') throw new AiUnavailableError('Docnity AI is busy right now. Please try again in a minute.', error.code);
        throw new AiUnavailableError(UNAVAILABLE, error.code);
      }
      throw error;
    }
  }

  /** Gemini answers this patient received in the last 24 hours. */
  static geminiAnswersSince(userId: string, since: Date) {
    // Free replies are stored without a model, so they are not counted.
    return prisma.aiMessage.count({
      where: { role: 'ASSISTANT', model: { not: null }, createdAt: { gte: since }, conversation: { userId } },
    });
  }

  private async enforceDailyLimit(userId: string, limit: number, lang: Lang = 'en') {
    if (!limit || limit <= 0) return;
    const used = await ChatService.geminiAnswersSince(userId, new Date(Date.now() - 24 * 60 * 60 * 1000));
    if (used >= limit) {
      throw new AiLimitError(withName(limitMessage(limit, lang), (await this.settings()).assistantName));
    }
  }

  private async patientContext(userId: string): Promise<PatientContext | undefined> {
    const profile = await prisma.patientProfile.findUnique({ where: { userId }, select: { dob: true, gender: true } }).catch(() => null);
    if (!profile) return undefined;
    return { age: ageFrom(profile.dob), gender: profile.gender ?? undefined };
  }

  /** Stores both turns (for a signed-in patient), updates insights and the lead, and returns the reply. */
  private async finish(
    ctx: {
      userId?: string;
      conversationId: string | null;
      message: string;
      clientMessageId?: string;
      settings: AiSettings;
      knownInsights: unknown;
    },
    reply: Omit<ChatReply, 'conversationId' | 'messageId'>,
    meta: FinishMeta = {},
    extras: ReplyExtras = {},
  ): Promise<ChatReply> {
    // Fixed replies say "Docnity AI": use the name the admin set.
    reply = { ...reply, reply: withName(reply.reply, ctx.settings.assistantName) };
    const { userId, conversationId, message } = ctx;
    if (!userId) return { ...reply, conversationId: null, messageId: null };
    const now = new Date();
    const insights = extras.insights ? mergeInsights(ctx.knownInsights, extras.insights, reply.services) : null;
    const insightsData = insights ? (compactInsights(insights) as object) : undefined;
    const result = await prisma.$transaction(async (tx) => {
      const conversation = conversationId
        ? await tx.aiConversation.update({
            where: { id: conversationId },
            data: { stage: reply.stage, lastMessageAt: now, messageCount: { increment: 2 }, ...(insightsData ? { insights: insightsData } : {}) },
          })
        : await tx.aiConversation.create({
            data: {
              userId, title: (reply.title ?? message).slice(0, 60), stage: reply.stage, messageCount: 2, lastMessageAt: now,
              ...(insightsData ? { insights: insightsData } : {}),
            },
          });
      const asked = await tx.aiMessage.create({
        data: { conversationId: conversation.id, role: 'USER', content: message, createdAt: now, clientMessageId: ctx.clientMessageId ?? null },
      });
      const assistant = await tx.aiMessage.create({
        data: {
          conversationId: conversation.id,
          role: 'ASSISTANT',
          content: reply.reply,
          caution: reply.caution ?? null,
          grounded: reply.grounded,
          replyToId: asked.id,
          stage: reply.stage,
          suggestions: reply.services as object[],
          followUps: reply.followUps,
          sources: reply.sources as object[],
          model: meta.model,
          tokensIn: meta.tokensIn,
          tokensOut: meta.tokensOut,
          latencyMs: meta.latencyMs,
          // A millisecond later, so ordering by time is stable.
          createdAt: new Date(now.getTime() + 1),
        },
      });
      return { conversationId: conversation.id, messageId: assistant.id, leadId: conversation.leadId };
    });

    // A suggested service is interest worth a call: raise or update the lead.
    // In the background, so the patient never waits for the CRM.
    if (ctx.settings.leadCapture && insights && reply.services.length) {
      void raiseChatLead({ userId, conversationId: result.conversationId, service: reply.services[0], insights })
        .catch((error) => logger.error(`[ai] Lead capture failed: ${(error as Error).message}`));
    }
    return { ...reply, conversationId: result.conversationId, messageId: result.messageId };
  }

  /** The patient's chats, newest first, with the last answer as a preview. */
  async listConversations(userId: string) {
    const rows = await prisma.aiConversation.findMany({
      where: { userId },
      orderBy: { lastMessageAt: 'desc' },
      take: 50,
      select: {
        id: true, title: true, stage: true, messageCount: true, lastMessageAt: true, createdAt: true,
        messages: { where: { role: 'ASSISTANT' }, orderBy: { createdAt: 'desc' }, take: 1, select: { content: true } },
      },
    });
    return rows.map(({ messages, ...c }) => ({ ...c, preview: messages[0]?.content.slice(0, 140) ?? null }));
  }

  async getConversation(userId: string, id: string) {
    const conversation = await prisma.aiConversation.findFirst({
      where: { id, userId },
      select: {
        id: true, title: true, stage: true, createdAt: true, lastMessageAt: true,
        messages: {
          orderBy: { createdAt: 'asc' },
          take: 200,
          select: { id: true, role: true, content: true, stage: true, suggestions: true, followUps: true, sources: true, caution: true, grounded: true, createdAt: true },
        },
      },
    });
    if (!conversation) throw new NotFoundError('Conversation not found.');
    return conversation;
  }

  async deleteConversation(userId: string, id: string) {
    const { count } = await prisma.aiConversation.deleteMany({ where: { id, userId } });
    if (!count) throw new NotFoundError('Conversation not found.');
  }
}

type FinishMeta = { model?: string; tokensIn?: number; tokensOut?: number; latencyMs?: number };

/** A stored assistant message as the reply the app received. */
export function toReply(m: {
  id: string; content: string; stage: string | null; suggestions: unknown; followUps: unknown; sources: unknown;
  caution: string | null; grounded: boolean | null;
}): Omit<ChatReply, 'conversationId'> {
  return {
    messageId: m.id,
    reply: m.content,
    stage: (m.stage ?? 'INFO') as Stage,
    followUps: Array.isArray(m.followUps) ? (m.followUps as string[]) : [],
    services: Array.isArray(m.suggestions) ? (m.suggestions as ServiceCard[]) : [],
    sources: Array.isArray(m.sources) ? (m.sources as ChatSource[]) : [],
    grounded: m.grounded ?? true,
    ...(m.caution ? { caution: m.caution } : {}),
  };
}

export const chatService = new ChatService();
