import config from '../../config';
import logger from '../../utils/logger';

/**
 * A thin client for the Gemini REST API: embeddings and JSON-mode generation.
 *
 * Kept dependency-free (global fetch) and injectable, so the RAG services can
 * be tested without the network. Every failure is classified into a GeminiError
 * code that the chat layer turns into a patient-safe message.
 */

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const EMBED_BATCH = 100;
const REQUEST_TIMEOUT_MS = 45_000;

export type GeminiErrorCode =
  | 'NOT_CONFIGURED'
  | 'BILLING'
  | 'RATE_LIMIT'
  | 'UNAVAILABLE'
  | 'BAD_REQUEST'
  | 'BLOCKED'
  | 'BAD_RESPONSE'
  | 'MODEL_GONE'
  | 'UNKNOWN';

export class GeminiError extends Error {
  constructor(public readonly code: GeminiErrorCode, message: string, public readonly status?: number) {
    super(message);
    this.name = 'GeminiError';
  }
  /** Worth trying again (or on the fallback model). */
  get retryable(): boolean {
    return this.code === 'RATE_LIMIT' || this.code === 'UNAVAILABLE';
  }
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface GeminiContent {
  role: 'user' | 'model';
  parts: ({ text: string } | { inlineData: { mimeType: string; data: string } })[];
}

export interface GenerateOptions {
  system: string;
  contents: GeminiContent[];
  /** OpenAPI-style schema for structured output. */
  responseSchema?: Record<string, unknown>;
  temperature?: number;
  maxOutputTokens?: number;
  /** Skip the fallback models (e.g. OCR, where a weaker model is pointless). */
  noFallback?: boolean;
}

export interface GenerateResult {
  text: string;
  model: string;
  tokensIn?: number;
  tokensOut?: number;
  /** Why the model stopped: MAX_TOKENS means the text was cut off. */
  finishReason?: string;
}

export type EmbedTask = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

export interface GeminiClientOptions {
  apiKey?: string;
  chatModel?: string;
  /** Tried in order when the chat model fails; comma-separated in the env. */
  fallbackModels?: string[];
  embeddingModel?: string;
  /** Gemini 3 thinking level ("minimal", "low", "medium", "high"); unset = the model's default. */
  thinkingLevel?: string;
  dimensions?: number;
  fetch?: Fetch;
  /** Delay between retries; tests pass 0. */
  retryDelayMs?: number;
}

/** Maps an HTTP failure from Gemini to an error code. */
export function classifyGeminiFailure(status: number, message: string): GeminiErrorCode {
  const m = message.toLowerCase();
  if (status === 402 || /prepayment|billing|credits? (are )?depleted|quota exceeded for .*free|payment/.test(m)) return 'BILLING';
  if (/no longer available|not found for api version|is not supported for generatecontent|deprecated/.test(m)) return 'MODEL_GONE';
  if (status === 429 || /resource.?exhausted|rate limit/.test(m)) return 'RATE_LIMIT';
  if (status >= 500 || /overloaded|unavailable/.test(m)) return 'UNAVAILABLE';
  if (status === 400 || status === 404) return 'BAD_REQUEST';
  if (status === 401 || status === 403) return /api key/.test(m) ? 'NOT_CONFIGURED' : 'BILLING';
  return 'UNKNOWN';
}

/** Scales a vector to unit length (Gemini only normalises the full 3072-d output). */
export function normalize(vector: number[]): number[] {
  let sum = 0;
  for (const v of vector) sum += v * v;
  const norm = Math.sqrt(sum);
  return norm > 0 ? vector.map((v) => v / norm) : vector;
}

export class GeminiClient {
  readonly chatModel: string;
  readonly fallbackModels: string[];
  readonly embeddingModel: string;
  readonly thinkingLevel?: string;
  readonly dimensions: number;
  private readonly apiKey?: string;
  private readonly fetchImpl: Fetch;
  private readonly retryDelayMs: number;

  constructor(options: GeminiClientOptions = {}) {
    this.apiKey = options.apiKey;
    this.chatModel = options.chatModel ?? 'gemini-3.5-flash';
    this.fallbackModels = (options.fallbackModels ?? ['gemini-3.5-flash-lite'])
      .map((m) => m.trim())
      .filter((m, i, all) => m && m !== this.chatModel && all.indexOf(m) === i);
    this.thinkingLevel = options.thinkingLevel?.trim() || undefined;
    this.embeddingModel = options.embeddingModel ?? 'gemini-embedding-2';
    this.dimensions = options.dimensions ?? 768;
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.retryDelayMs = options.retryDelayMs ?? 700;
  }

  get configured(): boolean {
    return !!this.apiKey;
  }

  private async call<T>(path: string, body: unknown): Promise<T> {
    if (!this.apiKey) throw new GeminiError('NOT_CONFIGURED', 'GEMINI_API_KEY is not set.');
    let response: Response;
    try {
      response = await this.fetchImpl(`${API_BASE}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new GeminiError('UNAVAILABLE', `Gemini request failed: ${(error as Error).message}`);
    }
    const raw = await response.text();
    let json: any = null;
    try { json = raw ? JSON.parse(raw) : null; } catch { /* handled below */ }
    if (!response.ok) {
      const message = json?.error?.message ?? (raw.slice(0, 300) || `HTTP ${response.status}`);
      throw new GeminiError(classifyGeminiFailure(response.status, message), message, response.status);
    }
    if (!json) throw new GeminiError('BAD_RESPONSE', 'Gemini returned an empty response.');
    return json as T;
  }

  /** Runs fn, retrying retryable failures twice with backoff. */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fn();
      } catch (error) {
        last = error;
        if (!(error instanceof GeminiError) || !error.retryable || attempt === 2) throw error;
        await new Promise((r) => setTimeout(r, this.retryDelayMs * (attempt + 1)));
      }
    }
    throw last;
  }

  /** Embeds texts in batches; returns one unit vector per input, in order. */
  async embed(texts: string[], task: EmbedTask, title?: string): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      const batch = texts.slice(i, i + EMBED_BATCH);
      const result = await this.withRetry(() =>
        this.call<{ embeddings?: { values: number[] }[] }>(`models/${this.embeddingModel}:batchEmbedContents`, {
          requests: batch.map((text) => ({
            model: `models/${this.embeddingModel}`,
            content: { parts: [{ text }] },
            taskType: task,
            outputDimensionality: this.dimensions,
            ...(task === 'RETRIEVAL_DOCUMENT' && title ? { title } : {}),
          })),
        }),
      );
      const vectors = result.embeddings ?? [];
      if (vectors.length !== batch.length || vectors.some((v) => v.values?.length !== this.dimensions)) {
        throw new GeminiError('BAD_RESPONSE', 'Gemini returned embeddings of an unexpected shape.');
      }
      out.push(...vectors.map((v) => normalize(v.values)));
    }
    return out;
  }

  private async generateWith(model: string, options: GenerateOptions): Promise<GenerateResult> {
    const result = await this.withRetry(() =>
      this.call<any>(`models/${model}:generateContent`, {
        systemInstruction: { parts: [{ text: options.system }] },
        contents: options.contents,
        generationConfig: {
          temperature: options.temperature ?? 0.4,
          // Thinking tokens count towards this limit, so leave room for them.
          maxOutputTokens: options.maxOutputTokens ?? 4096,
          ...(this.thinkingLevel ? { thinkingConfig: { thinkingLevel: this.thinkingLevel } } : {}),
          ...(options.responseSchema
            ? { responseMimeType: 'application/json', responseSchema: options.responseSchema }
            : {}),
        },
        safetySettings: [
          // Health questions mention bodies, injuries and medicines; the
          // default thresholds block too many legitimate symptom questions.
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
        ],
      }),
    );
    if (result.promptFeedback?.blockReason) {
      throw new GeminiError('BLOCKED', `Prompt blocked: ${result.promptFeedback.blockReason}`);
    }
    const candidate = result.candidates?.[0];
    const text: string = (candidate?.content?.parts ?? [])
      .filter((p: any) => typeof p.text === 'string' && !p.thought)
      .map((p: any) => p.text)
      .join('');
    if (!text) {
      const reason = candidate?.finishReason ?? 'EMPTY';
      // MAX_TOKENS with no text: the model spent the budget thinking.
      throw new GeminiError(reason === 'SAFETY' ? 'BLOCKED' : 'BAD_RESPONSE', `No text in response (${reason}).`);
    }
    return {
      text,
      model,
      tokensIn: result.usageMetadata?.promptTokenCount,
      tokensOut: result.usageMetadata?.candidatesTokenCount,
      finishReason: candidate?.finishReason,
    };
  }

  /**
   * Generates with the chat model, then each fallback model in turn when one
   * is overloaded, retired or returns nothing usable. Billing, blocked-content
   * and configuration errors stop at once: another model cannot fix them.
   */
  async generate(options: GenerateOptions): Promise<GenerateResult> {
    const models = options.noFallback ? [this.chatModel] : [this.chatModel, ...this.fallbackModels];
    let last: unknown;
    for (const [i, model] of models.entries()) {
      try {
        return await this.generateWith(model, options);
      } catch (error) {
        last = error;
        const next = models[i + 1];
        const worthTrying = error instanceof GeminiError
          && (error.retryable || ['BAD_REQUEST', 'BAD_RESPONSE', 'MODEL_GONE'].includes(error.code));
        if (!next || !worthTrying) throw error;
        logger.warn(`[ai] ${model} failed (${(error as GeminiError).code}: ${(error as Error).message.slice(0, 120)}); trying ${next}`);
      }
    }
    throw last;
  }
}

export const gemini = new GeminiClient({
  apiKey: config.GEMINI_API_KEY,
  chatModel: config.GEMINI_CHAT_MODEL,
  fallbackModels: config.GEMINI_FALLBACK_MODEL.split(','),
  embeddingModel: config.GEMINI_EMBEDDING_MODEL,
  thinkingLevel: config.GEMINI_THINKING_LEVEL,
  dimensions: config.AI_EMBEDDING_DIMENSIONS,
});
