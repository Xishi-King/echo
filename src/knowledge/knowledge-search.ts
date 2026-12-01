import type {
  KnowledgeChunk,
  KnowledgeLessonSummary,
  KnowledgeSearcher,
  KnowledgeSearchResult,
} from './types.js';
import type { KnowledgeIndex } from './knowledge-index.js';

export class LocalKnowledgeSearch implements KnowledgeSearcher {
  public constructor(
    private readonly index: KnowledgeIndex,
    private readonly defaultTopK: number,
  ) {}

  public async search(query: string, topK = this.defaultTopK): Promise<KnowledgeSearchResult> {
    return this.index.search(query, topK);
  }

  public async allChunks(): Promise<KnowledgeChunk[]> {
    return this.index.snapshot();
  }

  public async listLessons(): Promise<KnowledgeLessonSummary[]> {
    return this.index.listLessons();
  }
}
