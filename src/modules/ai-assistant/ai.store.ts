import config from '../../config';
import { VectorStore } from './ai.vector-store';

/** The process-wide vector store. */
export const vectorStore = new VectorStore(config.AI_EMBEDDING_DIMENSIONS);
