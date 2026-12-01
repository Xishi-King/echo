import type { FastifyBaseLogger } from 'fastify';

import type { AppConfig } from '../config/env.js';
import type { KnowledgeChunk } from '../knowledge/types.js';
import { isVagueFeedback, stripEmptyPraise } from '../learning/feedback-contract.js';
import type { LlmInput, LlmOutput, LlmProvider } from '../llm/llm-provider.js';
import { parseLookupRequest, stripLookupRequest } from '../llm/retrieval-request.js';
import type { OnDemandRetrieval, RetrievalContext } from './on-demand-retrieval.js';

export interface ReplyPipelineDependencies {
  config: AppConfig;
  llmProvider: LlmProvider;
  retrieval?: OnDemandRetrieval;
  logger: FastifyBaseLogger;
}

export interface ReplyPipelineInput {
  llmInput: LlmInput;
  retrievalContext?: RetrievalContext;
  correctionRequested?: boolean;
}

export interface ReplyPipelineResult {
  output: LlmOutput;
  knowledgeChunks: KnowledgeChunk[];
  usedLookup: boolean;
}

function mergeChunks(left: KnowledgeChunk[], right: KnowledgeChunk[]): KnowledgeChunk[] {
  const seen = new Set(left.map((chunk) => chunk.id));
  const merged = [...left];
  for (const chunk of right) {
    if (seen.has(chunk.id)) continue;
    seen.add(chunk.id);
    merged.push(chunk);
  }
  return merged;
}

/**
 * 一次学生回合的生成流程：
 * 1. 正常生成；
 * 2. 如果模型明确请求检索，执行一次并把证据补进上下文，再生成一次；
 * 3. 如果学生要纠错而回复太空泛，带更严的指令重试一次；
 * 4. 最终回复必须清掉检索标记。
 */
export class ReplyPipeline {
  public constructor(private readonly dependencies: ReplyPipelineDependencies) {}

  public async generate(input: ReplyPipelineInput): Promise<ReplyPipelineResult> {
    const llm = this.dependencies.llmProvider;
    let llmInput: LlmInput = { ...input.llmInput };
    let output = await llm.generateReply(llmInput);
    let usedLookup = false;

    const lookupAllowed =
      this.dependencies.config.ON_DEMAND_RETRIEVAL_ENABLED &&
      Boolean(this.dependencies.retrieval) &&
      llmInput.retrievalAllowed !== false &&
      !output.needsHumanHandoff;

    if (lookupAllowed) {
      const request = parseLookupRequest(output.text);
      if (request) {
        usedLookup = true;
        try {
          const outcome = await this.dependencies.retrieval?.run(
            request,
            input.retrievalContext ?? {},
          );
          if (outcome) {
            llmInput = {
              ...llmInput,
              knowledgeChunks: mergeChunks(llmInput.knowledgeChunks, outcome.knowledgeChunks),
              webResults: [...(llmInput.webResults ?? []), ...outcome.webResults],
              pronunciationInfo: outcome.pronunciationInfo ?? llmInput.pronunciationInfo,
              lookupNotes: [...(llmInput.lookupNotes ?? []), ...outcome.notes],
              retrievalAllowed: false,
            };
            this.dependencies.logger.info(
              { lookup: request.kind, notes: outcome.notes.length },
              '模型发起按需检索',
            );
            output = await llm.generateReply(llmInput);
          }
        } catch (error) {
          this.dependencies.logger.warn({ err: error }, '按需检索执行失败，按原回复继续');
        }
      }
    }

    let text = stripLookupRequest(output.text);

    if (
      input.correctionRequested &&
      !output.needsHumanHandoff &&
      text.trim() &&
      isVagueFeedback(text)
    ) {
      try {
        const strictOutput = await llm.generateReply({
          ...llmInput,
          retrievalAllowed: false,
          correctionStrict: true,
          temperatureOverride: llmInput.temperatureOverride ?? 0.5,
        });
        const strictText = stripLookupRequest(strictOutput.text);
        if (strictText.trim() && !strictOutput.needsHumanHandoff && !isVagueFeedback(strictText)) {
          output = strictOutput;
          text = strictText;
        } else {
          text = stripEmptyPraise(text);
        }
      } catch (error) {
        this.dependencies.logger.warn({ err: error }, '纠错重试失败，保留原回复');
        text = stripEmptyPraise(text);
      }
    }

    return {
      output: { ...output, text },
      knowledgeChunks: llmInput.knowledgeChunks,
      usedLookup,
    };
  }
}
