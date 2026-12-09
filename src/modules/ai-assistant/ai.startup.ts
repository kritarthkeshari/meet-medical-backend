import logger from '../../utils/logger';
import { vectorStore } from './ai.store';
import { knowledgeService } from './ai.knowledge.service';
import { gemini } from './gemini.client';

/** Detects pgvector (and builds its index) and resumes interrupted indexing. */
export function startAiAssistant(): void {
  void (async () => {
    await vectorStore.init();
    await knowledgeService.resumePending();
    if (!gemini.configured) logger.warn('[ai] GEMINI_API_KEY is not set: Docnity AI is off and the app uses its local guide.');
  })().catch((error) => logger.error(`[ai] Start-up failed: ${(error as Error).message}`));
}
