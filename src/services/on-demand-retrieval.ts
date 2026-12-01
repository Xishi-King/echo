import type { FastifyBaseLogger } from 'fastify';

import type { KnowledgeChunk, KnowledgeSearcher } from '../knowledge/types.js';
import type { GroupLevel } from '../members/group-level-service.js';
import type { PronunciationInfo, PronunciationProvider } from '../search/pronunciation.js';
import type { WebSearchProvider, WebSearchResult } from '../search/web-search.js';
import type { LookupRequest } from '../llm/retrieval-request.js';

export interface RetrievalContext {
  preferredLevel?: GroupLevel;
  allowedLevels?: Set<string>;
}

export interface RetrievalOutcome {
  knowledgeChunks: KnowledgeChunk[];
  webResults: WebSearchResult[];
  pronunciationInfo?: PronunciationInfo;
  /** 拼进 <lookup_result> 的可读证据，已按学生端安全口径去掉内部路径。 */
  notes: string[];
}

export interface OnDemandRetrievalDependencies {
  knowledgeSearcher: KnowledgeSearcher;
  webSearch?: WebSearchProvider;
  pronunciationProvider?: PronunciationProvider;
  logger: FastifyBaseLogger;
  topK?: number;
}

function clip(text: string, max: number): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

function formatChunks(chunks: KnowledgeChunk[]): string[] {
  return chunks.slice(0, 3).map((chunk, index) => {
    const { metadata } = chunk;
    return `[按需资料 ${index + 1}] level=${metadata.level}; lesson=${metadata.lesson}; section=${metadata.section}; sourceKind=${metadata.sourceKind}\n${clip(chunk.content, 700)}`;
  });
}

/**
 * 执行模型发起的一次检索请求。只做只读查询，最多一轮，失败按“没有结果”继续。
 * 这是对现有 provider 的兼容做法：不引入 function calling，也不要求模型支持 tools。
 */
export class OnDemandRetrieval {
  private readonly topK: number;

  public constructor(private readonly dependencies: OnDemandRetrievalDependencies) {
    this.topK = dependencies.topK ?? 4;
  }

  public async run(request: LookupRequest, context: RetrievalContext): Promise<RetrievalOutcome> {
    switch (request.kind) {
      case 'knowledge':
      case 'lesson':
        return this.searchKnowledge(request, context);
      case 'web':
        return this.searchWeb(request);
      case 'word':
        return this.lookupWord(request);
    }
  }

  private async searchKnowledge(
    request: LookupRequest,
    context: RetrievalContext,
  ): Promise<RetrievalOutcome> {
    try {
      const result = await this.dependencies.knowledgeSearcher.search(request.query, this.topK);
      let chunks = result.chunks;
      if (context.allowedLevels) {
        chunks = chunks.filter((chunk) => context.allowedLevels?.has(chunk.metadata.level));
      }
      return {
        knowledgeChunks: chunks,
        webResults: [],
        notes: chunks.length
          ? formatChunks(chunks)
          : [`[按需检索] 用“${clip(request.query, 60)}”没有找到足够相关的课程资料。`],
      };
    } catch (error) {
      this.dependencies.logger.warn(
        { err: error, lookup: request.kind },
        '按需知识检索失败，按无结果继续',
      );
      return { knowledgeChunks: [], webResults: [], notes: [] };
    }
  }

  private async searchWeb(request: LookupRequest): Promise<RetrievalOutcome> {
    if (!this.dependencies.webSearch) {
      return { knowledgeChunks: [], webResults: [], notes: [] };
    }
    try {
      const results = await this.dependencies.webSearch.search(request.query);
      return {
        knowledgeChunks: [],
        webResults: results,
        notes: results
          .slice(0, 3)
          .map((item) => `[按需联网] ${item.title} ${item.url}\n${clip(item.snippet, 400)}`),
      };
    } catch (error) {
      this.dependencies.logger.warn({ err: error }, '按需联网检索失败，按无结果继续');
      return { knowledgeChunks: [], webResults: [], notes: [] };
    }
  }

  private async lookupWord(request: LookupRequest): Promise<RetrievalOutcome> {
    if (!this.dependencies.pronunciationProvider) {
      return { knowledgeChunks: [], webResults: [], notes: [] };
    }
    const word = request.query.match(/[A-Za-z][A-Za-z'’-]{0,48}/u)?.[0];
    if (!word) return { knowledgeChunks: [], webResults: [], notes: [] };
    try {
      const info = await this.dependencies.pronunciationProvider.lookup(word);
      if (!info) return { knowledgeChunks: [], webResults: [], notes: [] };
      return {
        knowledgeChunks: [],
        webResults: [],
        pronunciationInfo: info,
        notes: [
          `[按需词典] ${info.word} 美式音标 ${info.phonetic ?? '无'}${
            info.usAudioUrl ? `；发音链接 ${info.usAudioUrl}` : ''
          }`,
        ],
      };
    } catch (error) {
      this.dependencies.logger.warn({ err: error, word }, '按需词典查询失败，按无结果继续');
      return { knowledgeChunks: [], webResults: [], notes: [] };
    }
  }
}
