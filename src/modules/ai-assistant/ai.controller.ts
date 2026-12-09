import type { Request, Response } from 'express';
import prisma from '../../utils/prisma';
import { sendSuccess } from '../../utils/response.util';
import { BadRequestError } from '../../utils/errors';
import { chatService, AiLimitError, AiUnavailableError } from './ai.chat.service';
import { knowledgeService } from './ai.knowledge.service';
import { brandingOf, getSettings, saveSettings } from './ai.settings';
import { gemini } from './gemini.client';
import { vectorStore } from './ai.store';
import { clearCatalogCache, loadCatalog } from './ai.catalog';
import { getAdminConversation, listAdminConversations } from './ai.admin-chats';

const userId = (req: Request) => req.user!.id;

export const AiController = {
  // ── Public ─────────────────────────────────────────────────────────────────
  /** The assistant's name and images for the app and website (no sign-in). */
  async branding(_req: Request, res: Response) {
    res.set('Cache-Control', 'public, max-age=300');
    sendSuccess(res, 'AI branding', brandingOf(await getSettings()));
  },

  // ── Patient ────────────────────────────────────────────────────────────────
  async status(_req: Request, res: Response) {
    sendSuccess(res, 'AI status', await chatService.status());
  },

  async chat(req: Request, res: Response) {
    try {
      const reply = await chatService.reply({
        userId: userId(req),
        message: req.body.message,
        conversationId: req.body.conversationId ?? undefined,
        clientMessageId: req.body.clientMessageId,
      });
      sendSuccess(res, 'Reply', reply);
    } catch (error) {
      // The app falls back to its local guide on this code.
      if (error instanceof AiUnavailableError) {
        res.status(503).json({ status: 'error', code: 'AI_UNAVAILABLE', reason: error.reason, message: error.message });
        return;
      }
      if (error instanceof AiLimitError) {
        res.status(429).json({ status: 'error', code: error.code, message: error.message });
        return;
      }
      throw error;
    }
  },

  async conversations(req: Request, res: Response) {
    sendSuccess(res, 'Conversations', await chatService.listConversations(userId(req)));
  },

  async conversation(req: Request, res: Response) {
    sendSuccess(res, 'Conversation', await chatService.getConversation(userId(req), req.params.id));
  },

  async deleteConversation(req: Request, res: Response) {
    await chatService.deleteConversation(userId(req), req.params.id);
    sendSuccess(res, 'Conversation deleted');
  },

  // ── Admin ──────────────────────────────────────────────────────────────────
  async adminStatus(_req: Request, res: Response) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [byStatus, chunks, conversations, messages24h, conversations24h, settings, catalog, backend] = await Promise.all([
      prisma.aiKnowledgeDocument.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.aiKnowledgeChunk.count(),
      prisma.aiConversation.count(),
      prisma.aiMessage.count({ where: { role: 'USER', createdAt: { gte: since } } }),
      prisma.aiConversation.count({ where: { createdAt: { gte: since } } }),
      getSettings(),
      loadCatalog(),
      vectorStore.init(),
    ]);
    const stageRows = await prisma.aiMessage.groupBy({ by: ['stage'], where: { role: 'ASSISTANT', createdAt: { gte: since } }, _count: { _all: true } });
    sendSuccess(res, 'AI status', {
      configured: gemini.configured,
      enabled: settings.enabled,
      chatModel: gemini.chatModel,
      fallbackModel: gemini.fallbackModels.join(', ') || 'none',
      embeddingModel: gemini.embeddingModel,
      dimensions: gemini.dimensions,
      vectorBackend: backend,
      documents: Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])),
      chunks,
      catalogServices: catalog.length,
      conversations,
      last24h: {
        messages: messages24h,
        conversations: conversations24h,
        stages: Object.fromEntries(stageRows.map((r) => [r.stage ?? 'UNKNOWN', r._count._all])),
      },
    });
  },

  async listDocuments(req: Request, res: Response) {
    sendSuccess(res, 'Documents', await knowledgeService.list(req.query as { search?: string; status?: 'PROCESSING' | 'READY' | 'FAILED' }));
  },

  async uploadDocument(req: Request, res: Response) {
    const file = req.file;
    if (!file) throw new BadRequestError('Choose a PDF to upload (form field "file").');
    const document = await knowledgeService.upload({
      buffer: file.buffer,
      fileName: file.originalname,
      title: typeof req.body.title === 'string' ? req.body.title : undefined,
      category: typeof req.body.category === 'string' ? req.body.category : undefined,
      userId: userId(req),
    });
    sendSuccess(res, 'Uploaded. Indexing has started.', document, 201);
  },

  async getDocument(req: Request, res: Response) {
    sendSuccess(res, 'Document', await knowledgeService.get(req.params.id));
  },

  async updateDocument(req: Request, res: Response) {
    sendSuccess(res, 'Document updated', await knowledgeService.update(req.params.id, req.body));
  },

  async reindexDocument(req: Request, res: Response) {
    sendSuccess(res, 'Re-indexing started', await knowledgeService.reindex(req.params.id));
  },

  async deleteDocument(req: Request, res: Response) {
    await knowledgeService.remove(req.params.id);
    sendSuccess(res, 'Document deleted');
  },

  async search(req: Request, res: Response) {
    const settings = await getSettings();
    try {
      const [vector] = await gemini.embed([req.body.query], 'RETRIEVAL_QUERY');
      const hits = await vectorStore.search(vector, Math.max(settings.topK, 8), 0);
      sendSuccess(res, 'Search results', hits.map((h) => ({ ...h, used: h.score >= settings.minScore })));
    } catch (error) {
      res.status(503).json({ status: 'error', code: 'AI_UNAVAILABLE', message: (error as Error).message });
    }
  },

  async playground(req: Request, res: Response) {
    try {
      clearCatalogCache();
      const reply = await chatService.reply({ message: req.body.message, history: req.body.history });
      sendSuccess(res, 'Reply', reply);
    } catch (error) {
      if (error instanceof AiUnavailableError) {
        res.status(503).json({ status: 'error', code: 'AI_UNAVAILABLE', reason: error.reason, message: error.reason === 'BILLING' ? 'Gemini billing problem: the API key has no credits. Top up billing in Google AI Studio.' : error.message });
        return;
      }
      throw error;
    }
  },

  async adminConversations(req: Request, res: Response) {
    const q = req.query as unknown as { search?: string; stage?: string; withLead?: 'true' | 'false'; page: number; limit: number };
    sendSuccess(res, 'Conversations', await listAdminConversations(q));
  },

  async adminConversation(req: Request, res: Response) {
    sendSuccess(res, 'Conversation', await getAdminConversation(req.params.id));
  },

  async getSettings(_req: Request, res: Response) {
    sendSuccess(res, 'AI settings', await getSettings());
  },

  async saveSettings(req: Request, res: Response) {
    sendSuccess(res, 'AI settings saved', await saveSettings(req.body));
  },
};
