import crypto from 'crypto';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { gemini, GeminiClient, GeminiError } from './gemini.client';
import { extractPdf, MAX_PDF_BYTES, splitOcrPages } from './ai.pdf';
import { chunkPages, type PageText } from './ai.text';
import { vectorStore } from './ai.store';

/**
 * The admin side of the knowledge base: upload a PDF, keep its text, and index
 * it (chunk + embed) in the background. Indexing runs one document at a time
 * in this process; documents left PROCESSING by a restart are picked up again
 * at start-up.
 */

/** Pages joined with markers, so a re-index can recover page numbers. */
export function serializePages(pages: PageText[]): string {
  return pages.map((p) => `=== Page ${p.page} ===\n${p.text.trim()}`).join('\n\n');
}

export function deserializePages(content: string): PageText[] {
  return splitOcrPages(content);
}

const MAX_CHUNKS = 4000;

const listSelect = {
  id: true, title: true, category: true, fileName: true, fileSize: true, pageCount: true,
  status: true, error: true, chunkCount: true, isActive: true, embeddingModel: true,
  uploadedById: true, indexedAt: true, createdAt: true, updatedAt: true,
} as const;

let queue: Promise<void> = Promise.resolve();
const queued = new Set<string>();

export class KnowledgeService {
  constructor(private readonly client: GeminiClient = gemini) {}

  /** Adds a document to the indexing queue (once). */
  enqueue(documentId: string): void {
    if (queued.has(documentId)) return;
    queued.add(documentId);
    queue = queue
      .then(() => this.index(documentId))
      .catch((error) => { logger.error(`[ai] Indexing ${documentId} crashed: ${(error as Error).message}`); })
      .finally(() => { queued.delete(documentId); });
  }

  /** Resolves once everything queued so far has been indexed (tests, scripts). */
  drain(): Promise<void> {
    return queue;
  }

  async upload(input: { buffer: Buffer; fileName: string; title?: string; category?: string; userId?: string }) {
    if (!input.buffer?.length) throw new BadRequestError('Choose a PDF to upload.');
    if (input.buffer.length > MAX_PDF_BYTES) throw new BadRequestError('The PDF is larger than 10 MB.');
    let extracted;
    try {
      extracted = await extractPdf(input.buffer, this.client);
    } catch (error) {
      throw new BadRequestError((error as Error).message);
    }
    const content = serializePages(extracted.pages);
    const contentHash = crypto.createHash('sha256').update(content).digest('hex');
    const duplicate = await prisma.aiKnowledgeDocument.findFirst({ where: { contentHash }, select: { id: true, title: true } });
    if (duplicate) throw new ConflictError(`This PDF is already in the knowledge base as "${duplicate.title}".`);

    const title = (input.title?.trim() || input.fileName.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ')).slice(0, 200);
    const document = await prisma.aiKnowledgeDocument.create({
      data: {
        title,
        category: input.category?.trim().slice(0, 80) || null,
        fileName: input.fileName.slice(0, 255),
        fileSize: input.buffer.length,
        pageCount: extracted.pageCount,
        content,
        contentHash,
        uploadedById: input.userId ?? null,
      },
      select: listSelect,
    });
    this.enqueue(document.id);
    return { ...document, extraction: extracted.method };
  }

  /** Chunks and embeds one document, replacing its previous chunks. */
  async index(documentId: string): Promise<void> {
    const document = await prisma.aiKnowledgeDocument.findUnique({ where: { id: documentId } });
    if (!document) return;
    const started = Date.now();
    try {
      await prisma.aiKnowledgeDocument.update({ where: { id: documentId }, data: { status: 'PROCESSING', error: null } });
      const chunks = chunkPages(deserializePages(document.content));
      if (!chunks.length) throw new Error('No text to index in this document.');
      if (chunks.length > MAX_CHUNKS) throw new Error(`The document is too large (${chunks.length} chunks; the limit is ${MAX_CHUNKS}). Split it into smaller PDFs.`);
      const vectors = await this.client.embed(chunks.map((c) => c.content), 'RETRIEVAL_DOCUMENT', document.title);
      await prisma.$transaction([
        prisma.aiKnowledgeChunk.deleteMany({ where: { documentId } }),
        prisma.aiKnowledgeChunk.createMany({
          data: chunks.map((c, i) => ({ documentId, position: c.position, page: c.page, content: c.content, embedding: vectors[i] })),
        }),
        prisma.aiKnowledgeDocument.update({
          where: { id: documentId },
          data: { status: 'READY', chunkCount: chunks.length, embeddingModel: this.client.embeddingModel, indexedAt: new Date(), error: null },
        }),
      ]);
      logger.info(`[ai] Indexed "${document.title}": ${chunks.length} chunks in ${Date.now() - started} ms`);
    } catch (error) {
      const message = error instanceof GeminiError && error.code === 'BILLING'
        ? 'Gemini billing problem: the API key has no credits. Top up billing in Google AI Studio, then re-index.'
        : (error as Error).message;
      logger.error(`[ai] Indexing "${document.title}" failed: ${message}`);
      await prisma.aiKnowledgeDocument.update({ where: { id: documentId }, data: { status: 'FAILED', error: message.slice(0, 2000) } }).catch(() => undefined);
    } finally {
      vectorStore.invalidate();
    }
  }

  /** Re-queues documents a restart interrupted. */
  async resumePending(): Promise<void> {
    const pending = await prisma.aiKnowledgeDocument.findMany({ where: { status: 'PROCESSING' }, select: { id: true } });
    for (const { id } of pending) this.enqueue(id);
    if (pending.length) logger.info(`[ai] Resuming indexing of ${pending.length} document(s)`);
  }

  list(query: { search?: string; status?: 'PROCESSING' | 'READY' | 'FAILED' } = {}) {
    return prisma.aiKnowledgeDocument.findMany({
      where: {
        ...(query.status ? { status: query.status } : {}),
        ...(query.search ? { OR: [
          { title: { contains: query.search, mode: 'insensitive' as const } },
          { category: { contains: query.search, mode: 'insensitive' as const } },
          { fileName: { contains: query.search, mode: 'insensitive' as const } },
        ] } : {}),
      },
      select: listSelect,
      orderBy: { createdAt: 'desc' },
    });
  }

  async get(id: string) {
    const document = await prisma.aiKnowledgeDocument.findUnique({
      where: { id },
      select: {
        ...listSelect,
        chunks: { select: { id: true, position: true, page: true, content: true }, orderBy: { position: 'asc' }, take: 50 },
      },
    });
    if (!document) throw new NotFoundError('Document not found.');
    return document;
  }

  async update(id: string, data: { title?: string; category?: string | null; isActive?: boolean }) {
    await this.get(id);
    const document = await prisma.aiKnowledgeDocument.update({
      where: { id },
      data: {
        ...(data.title !== undefined ? { title: data.title.trim().slice(0, 200) } : {}),
        ...(data.category !== undefined ? { category: data.category?.trim().slice(0, 80) || null } : {}),
        ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
      },
      select: listSelect,
    });
    vectorStore.invalidate();
    return document;
  }

  async reindex(id: string) {
    const document = await this.get(id);
    await prisma.aiKnowledgeDocument.update({ where: { id }, data: { status: 'PROCESSING', error: null } });
    this.enqueue(id);
    return { ...document, status: 'PROCESSING' as const, chunks: undefined };
  }

  async remove(id: string) {
    await this.get(id);
    await prisma.aiKnowledgeDocument.delete({ where: { id } });
    vectorStore.invalidate();
  }
}

export const knowledgeService = new KnowledgeService();
