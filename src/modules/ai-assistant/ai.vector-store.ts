import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';

/**
 * Similarity search over knowledge chunks.
 *
 * Embeddings live in ai_knowledge_chunks.embedding (double precision[]), so the
 * feature works on any Postgres. When the pgvector extension is installed the
 * store builds an HNSW index on embedding::vector(N) and searches in SQL;
 * otherwise it keeps the active embeddings in memory and scores them in Node,
 * which is fine for a few tens of thousands of chunks.
 */

/** Titles or categories that mark a PDF as rules for running the chat. */
export const PLAYBOOK_PATTERN = '(flow|rules?|playbook|conversation|guideline|sop|script)';
const PLAYBOOK_RE = new RegExp(PLAYBOOK_PATTERN, 'i');

export function isPlaybook(title: string, category?: string | null): boolean {
  return PLAYBOOK_RE.test(title) || PLAYBOOK_RE.test(category ?? '');
}

export interface SearchHit {
  chunkId: string;
  documentId: string;
  title: string;
  page: number | null;
  content: string;
  score: number;
}

export type VectorBackend = 'pgvector' | 'memory';

interface CachedChunk {
  chunkId: string;
  documentId: string;
  title: string;
  page: number | null;
  content: string;
  embedding: Float32Array;
  /** From a conversation-rules PDF (see isPlaybook). */
  playbook?: boolean;
}

const INDEX_NAME = 'ai_knowledge_chunks_embedding_hnsw';

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Keeps the best k by score; ties keep the earlier. */
export function topK<T extends { score: number }>(items: T[], k: number): T[] {
  return [...items].sort((x, y) => y.score - x.score).slice(0, k);
}

export class VectorStore {
  private backend: VectorBackend | null = null;
  private cache: CachedChunk[] | null = null;
  private loading: Promise<CachedChunk[]> | null = null;

  constructor(private readonly dimensions: number) {}

  /** Detects pgvector and makes sure its index exists. Safe to call repeatedly. */
  async init(): Promise<VectorBackend> {
    if (this.backend) return this.backend;
    try {
      const rows = await prisma.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM pg_extension WHERE extname = 'vector'`;
      if (rows.length) {
        await prisma.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS "${INDEX_NAME}" ON "ai_knowledge_chunks" ` +
          `USING hnsw ((embedding::vector(${this.dimensions})) vector_cosine_ops)`,
        );
        this.backend = 'pgvector';
      } else {
        this.backend = 'memory';
      }
    } catch (error) {
      logger.warn(`[ai] pgvector unavailable, using in-memory search: ${(error as Error).message}`);
      this.backend = 'memory';
    }
    logger.info(`[ai] Vector search backend: ${this.backend}`);
    return this.backend;
  }

  get currentBackend(): VectorBackend | null {
    return this.backend;
  }

  /** Call after documents change so the in-memory copy reloads. */
  invalidate(): void {
    this.cache = null;
    this.knowledgeCheck = null;
  }

  private knowledgeCheck: { at: number; value: boolean } | null = null;

  /** Whether any active, indexed chunk exists (cached for a minute). */
  async hasKnowledge(): Promise<boolean> {
    if (this.knowledgeCheck && Date.now() - this.knowledgeCheck.at < 60_000) return this.knowledgeCheck.value;
    const one = await prisma.aiKnowledgeChunk.findFirst({
      where: { document: { isActive: true, status: 'READY' } },
      select: { id: true },
    });
    this.knowledgeCheck = { at: Date.now(), value: !!one };
    return !!one;
  }

  private async load(): Promise<CachedChunk[]> {
    if (this.cache) return this.cache;
    if (!this.loading) {
      this.loading = (async () => {
        const rows = await prisma.aiKnowledgeChunk.findMany({
          where: { document: { isActive: true, status: 'READY' } },
          select: { id: true, documentId: true, page: true, content: true, embedding: true, document: { select: { title: true, category: true } } },
        });
        const chunks = rows
          .filter((r) => r.embedding.length === this.dimensions)
          .map((r) => ({
            chunkId: r.id,
            documentId: r.documentId,
            title: r.document.title,
            playbook: isPlaybook(r.document.title, r.document.category),
            page: r.page,
            content: r.content,
            embedding: Float32Array.from(r.embedding),
          }));
        this.cache = chunks;
        return chunks;
      })().finally(() => { this.loading = null; });
    }
    return this.loading;
  }

  async search(query: number[], k: number, minScore: number): Promise<SearchHit[]> {
    const backend = await this.init();
    if (backend === 'pgvector') {
      try {
        const literal = `[${query.join(',')}]`;
        const rows = await prisma.$queryRaw<{ id: string; documentId: string; title: string; page: number | null; content: string; score: number }[]>(Prisma.sql`
          SELECT c.id, c."documentId", d.title, c.page, c.content,
                 1 - (c.embedding::vector(${Prisma.raw(String(this.dimensions))}) <=> ${literal}::vector) AS score
          FROM ai_knowledge_chunks c
          JOIN ai_knowledge_documents d ON d.id = c."documentId"
          WHERE d."isActive" = true AND d.status = 'READY'
          ORDER BY c.embedding::vector(${Prisma.raw(String(this.dimensions))}) <=> ${literal}::vector
          LIMIT ${k}`);
        return rows
          .map((r) => ({ chunkId: r.id, documentId: r.documentId, title: r.title, page: r.page, content: r.content, score: Number(r.score) }))
          .filter((h) => h.score >= minScore);
      } catch (error) {
        logger.error(`[ai] pgvector search failed, falling back to memory: ${(error as Error).message}`);
      }
    }
    const chunks = await this.load();
    const scored = chunks.map((c) => ({ ...c, score: cosine(query, c.embedding) }));
    return topK(scored.filter((h) => h.score >= minScore), k).map(({ embedding: _e, playbook: _p, ...hit }) => hit);
  }

  /**
   * The best-matching parts of Docnity's conversation playbooks (PDFs whose
   * title or category says flow, rules, playbook, conversation, guideline or
   * SOP). No similarity threshold: these steer every chat, so the closest
   * parts are always offered.
   */
  async searchPlaybook(query: number[], k: number): Promise<SearchHit[]> {
    const backend = await this.init();
    if (backend === 'pgvector') {
      try {
        const literal = `[${query.join(',')}]`;
        const rows = await prisma.$queryRaw<{ id: string; documentId: string; title: string; page: number | null; content: string; score: number }[]>(Prisma.sql`
          SELECT c.id, c."documentId", d.title, c.page, c.content,
                 1 - (c.embedding::vector(${Prisma.raw(String(this.dimensions))}) <=> ${literal}::vector) AS score
          FROM ai_knowledge_chunks c
          JOIN ai_knowledge_documents d ON d.id = c."documentId"
          WHERE d."isActive" = true AND d.status = 'READY'
            AND (d.title ~* ${PLAYBOOK_PATTERN} OR COALESCE(d.category, '') ~* ${PLAYBOOK_PATTERN})
          ORDER BY c.embedding::vector(${Prisma.raw(String(this.dimensions))}) <=> ${literal}::vector
          LIMIT ${k}`);
        return rows.map((r) => ({ chunkId: r.id, documentId: r.documentId, title: r.title, page: r.page, content: r.content, score: Number(r.score) }));
      } catch (error) {
        logger.error(`[ai] pgvector playbook search failed, falling back to memory: ${(error as Error).message}`);
      }
    }
    const chunks = (await this.load()).filter((c) => c.playbook);
    const scored = chunks.map((c) => ({ ...c, score: cosine(query, c.embedding) }));
    return topK(scored, k).map(({ embedding: _e, playbook: _p, ...hit }) => hit);
  }
}

