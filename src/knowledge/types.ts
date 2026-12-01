export type KnowledgeSourceKind =
  'curated' | 'course_text' | 'class_transcript' | 'support_playbook';

export type KnowledgeAudience = 'student' | 'assistant_internal';
export type KnowledgeAnswerMode = 'quote' | 'summarize';

export interface KnowledgeMetadata {
  level: string;
  lesson: string;
  section: string;
  type: string;
  version: number;
  active: boolean;
  tags: string[];
  /** 人工确认的主题别名；不从通用学习词或人物姓名自动推断。 */
  aliases?: string[];
  sourceKind: KnowledgeSourceKind;
  priority: number;
  audience: KnowledgeAudience;
  answerMode: KnowledgeAnswerMode;
  sourceTitle?: string;
  sourceFingerprint?: string;
  sourcePath: string;
}

export interface KnowledgeChunk {
  id: string;
  content: string;
  metadata: KnowledgeMetadata;
  score: number;
}

export interface KnowledgeSearchResult {
  chunks: KnowledgeChunk[];
  hasHighRelevance: boolean;
  query: string;
}

export interface KnowledgeLessonSummary {
  level: string;
  lesson: string;
  types: string[];
  sections: string[];
  tags: string[];
}

export interface KnowledgeSearcher {
  search(query: string, topK?: number): Promise<KnowledgeSearchResult>;
  /** 返回全部已加载片段（不带检索阈值），供语音评分等场景使用。 */
  allChunks?(): Promise<KnowledgeChunk[]>;
  listLessons?(): Promise<KnowledgeLessonSummary[]>;
}
