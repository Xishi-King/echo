import { z } from 'zod';
import { randomUUID } from 'node:crypto';

import { AppError } from '../utils/errors.js';
import { ConcurrencyLimiter } from '../utils/concurrency-limiter.js';
import { withRetry } from '../utils/retry.js';
import type { LlmInput, LlmOutput, LlmProvider } from './llm-provider.js';
import { buildUserPrompt, HUMAN_CONFIRMATION_SENTINEL, SYSTEM_PROMPT } from './prompts.js';
import { deliverySystemGuide, parseDeliveryEnvelope } from '../speech/reply-delivery.js';
import { deepSeekThinking, type DeepSeekRequestPolicy } from './deepseek-request.js';
import {
  completionFinishReason,
  notifyLlmUsage,
  parseLlmUsage,
  type LlmUsageObserver,
} from './usage.js';
import { estimateTextTokens, latestTurnsWithinBudget } from '../conversation/context-budget.js';

const chatCompletionSchema = z.object({
  choices: z.array(
    z.object({
      message: z.object({ content: z.string().nullable().optional() }),
    }),
  ),
});

class ReplyFormatError extends AppError {
  public constructor(retryable: boolean) {
    // Never log raw completions: they can contain private text or reasoning_content.
    super('LLM_ERROR', '文字大模型返回格式无效或回复为空', { retryable });
  }
}

class AmbientDecisionFormatError extends ReplyFormatError {
  public constructor() {
    super(false);
  }
}

export interface OpenAiCompatibleProviderOptions extends DeepSeekRequestPolicy {
  structuredMinTokens?: number;
  purpose?: string;
  onUsage?: LlmUsageObserver;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxTokens: number;
  contextWindowTokens?: number;
  temperature: number;
  retries: number;
  maxConcurrentCalls?: number;
  botName?: string;
  breakerThreshold?: number;
  breakerCooldownMs?: number;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

export class OpenAiCompatibleProvider implements LlmProvider {
  private readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  private readonly limiter: ConcurrencyLimiter;
  private consecutiveFailures = 0;
  private breakerOpenUntil = 0;
  private pendingRecoveryNote: string | undefined;

  public constructor(private readonly options: OpenAiCompatibleProviderOptions) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.limiter = new ConcurrencyLimiter(options.maxConcurrentCalls ?? 10);
  }

  public async generateReply(input: LlmInput): Promise<LlmOutput> {
    return this.limiter.run(() => this.generateReplyInternal(input));
  }

  private async generateReplyInternal(input: LlmInput): Promise<LlmOutput> {
    if (Date.now() < this.breakerOpenUntil) {
      throw new AppError('LLM_CIRCUIT_OPEN', '文字大模型服务暂时熔断，请稍后再试', {
        retryable: false,
      });
    }
    try {
      let output: LlmOutput;
      try {
        output = await this.callCompletion(input);
      } catch (error) {
        if (error instanceof AmbientDecisionFormatError) {
          // Repair the decision format once. Never infer consent to interrupt from a nonempty reply.
          output = await this.callCompletion(input, false, true);
        } else {
          if (
            !(error instanceof ReplyFormatError) ||
            !input.deliveryControl ||
            input.deliveryControl.allowSilence ||
            input.jsonOutput
          )
            throw error;
          // A delivery-format failure must not prevent a normal conversation.
          // Retry ONCE without JSON mode; ambient decisions/assessment remain fail-closed.
          output = await this.callCompletion(input, true);
        }
        if (input.deliveryControl)
          output.delivery ??= input.deliveryControl.textOnly
            ? 'text'
            : input.deliveryControl.defaultMode;
      }
      this.recordSuccess(output);
      return output;
    } catch (error) {
      this.recordFailure();
      throw error;
    }
  }

  private async callCompletion(
    input: LlmInput,
    plainFallback = false,
    strictDecision = false,
  ): Promise<LlmOutput> {
    const endpoint = this.options.baseUrl.endsWith('/chat/completions')
      ? this.options.baseUrl
      : `${this.options.baseUrl.replace(/\/$/u, '')}/chat/completions`;
    const requestedTokens = input.maxTokensOverride ?? this.options.maxTokens;
    const purpose = input.purpose ?? this.options.purpose ?? 'chat';
    const structured =
      purpose.startsWith('operations') ||
      purpose.startsWith('collection.') ||
      purpose === 'enrollment' ||
      purpose === 'voice.assessment';
    const thinking = deepSeekThinking(endpoint, requestedTokens, this.options.timeoutMs, {
      ...this.options,
      thinkingMinTokens: structured
        ? (this.options.structuredMinTokens ?? 16_384)
        : this.options.thinkingMinTokens,
    });
    const timeoutMs = thinking?.timeoutMs ?? this.options.timeoutMs;
    const maxTokens = thinking?.maxTokens ?? requestedTokens;
    const system =
      (input.systemPromptOverride ??
        SYSTEM_PROMPT.replaceAll('__BOT_NAME__', this.options.botName ?? 'Echo')) +
      (plainFallback
        ? '\n本轮只输出给对方看的回复正文，不要输出 JSON、delivery 或控制字段。保留原有课程证据、安全和人设规则；需要转人工时只输出原转人工标记。'
        : deliverySystemGuide(input)) +
      (strictDecision
        ? '\n格式修正：本轮必须输出JSON，必须同时包含reply、delivery、shouldReply三个字段。shouldReply只能是true或false，不能省略；请明确判断是否应该回复，不得只写正文。'
        : '');
    let prompt = input.userPromptOverride;
    if (
      prompt === undefined &&
      this.options.contextWindowTokens &&
      input.conversationHistory.length
    ) {
      const noHistory = buildUserPrompt({ ...input, conversationHistory: [] });
      const room =
        this.options.contextWindowTokens -
        maxTokens -
        16_384 -
        estimateTextTokens(system) -
        estimateTextTokens(noHistory);
      const history = latestTurnsWithinBudget(input.conversationHistory, room);
      prompt = history.length
        ? buildUserPrompt({ ...input, conversationHistory: history })
        : noHistory;
    }
    prompt ??= buildUserPrompt(input);
    const callId = randomUUID();
    let attempt = 0;
    return withRetry(
      async () => {
        attempt++;
        const requestId = randomUUID();
        const startedAt = Date.now();
        const observe = (
          status: 'response' | 'truncated' | 'network_error' | 'http_error' | 'invalid_json',
          raw?: unknown,
          httpStatus?: number,
        ) => {
          const usage = parseLlmUsage(raw);
          notifyLlmUsage(this.options.onUsage, {
            callId,
            attempt,
            requestId,
            purpose,
            model: this.options.model,
            elapsedMs: Date.now() - startedAt,
            status,
            httpStatus,
            reasoningEffort: thinking?.params.reasoning_effort,
            outputBudget: maxTokens,
            finishReason: completionFinishReason(raw),
            usageAvailable: usage !== undefined,
            usage,
          });
        };
        let response: Response;
        try {
          response = await this.fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${this.options.apiKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model: this.options.model,
              messages: [
                { role: 'system', content: system },
                { role: 'user', content: prompt },
              ],
              max_tokens: maxTokens,
              ...(thinking?.params ?? {
                temperature: input.temperatureOverride ?? this.options.temperature,
              }),
              ...((input.deliveryControl && !plainFallback) || input.jsonOutput
                ? { response_format: { type: 'json_object' } }
                : {}),
            }),
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          observe('network_error');
          throw new AppError('LLM_ERROR', '文字大模型网络请求失败', {
            retryable: true,
            cause: error,
          });
        }

        if (!response.ok) {
          observe('http_error', undefined, response.status);
          throw new AppError('LLM_ERROR', `文字大模型返回 HTTP ${response.status}`, {
            retryable: response.status === 429 || response.status >= 500,
          });
        }

        let raw: unknown;
        try {
          raw = await response.json();
        } catch {
          observe('invalid_json', undefined, response.status);
          throw new AppError('LLM_ERROR', '文字大模型返回非 JSON 响应', {
            retryable: true,
          });
        }
        observe(
          completionFinishReason(raw) === 'length' ? 'truncated' : 'response',
          raw,
          response.status,
        );
        if (completionFinishReason(raw) === 'length')
          throw new AppError('LLM_OUTPUT_TRUNCATED', '模型生成达到预算，结果未完整返回', {
            retryable: false,
          });
        const parsed = chatCompletionSchema.safeParse(raw);
        const text = parsed.success ? parsed.data.choices[0]?.message.content?.trim() : undefined;
        if (!text) {
          throw new ReplyFormatError(!input.deliveryControl);
        }
        let decoded: ReturnType<typeof parseDeliveryEnvelope>;
        try {
          decoded = input.deliveryControl
            ? parseDeliveryEnvelope(text)
            : { text, delivery: undefined, shouldReply: undefined };
        } catch {
          throw new ReplyFormatError(false);
        }
        if (!decoded.text.trim() && !input.deliveryControl?.allowSilence)
          throw new ReplyFormatError(false);
        if (input.deliveryControl?.allowSilence && typeof decoded.shouldReply !== 'boolean')
          throw new AmbientDecisionFormatError();
        if (decoded.text === HUMAN_CONFIRMATION_SENTINEL) {
          return {
            text: '',
            provider: 'openai-compatible',
            model: this.options.model,
            needsHumanHandoff: true,
          };
        }
        return {
          text: decoded.text,
          delivery: decoded.delivery,
          shouldReply: decoded.shouldReply,
          provider: 'openai-compatible',
          model: this.options.model,
        };
      },
      {
        retries: this.options.retries,
        timeoutMs: timeoutMs + 1000,
        operationName: '文字大模型请求',
        shouldRetry: (error) => error instanceof AppError && error.retryable,
      },
    );
  }

  private recordSuccess(output: LlmOutput): void {
    this.consecutiveFailures = 0;
    this.breakerOpenUntil = 0;
    if (this.pendingRecoveryNote && output.text.trim()) {
      output.text = `${output.text}\n${this.pendingRecoveryNote}`;
      this.pendingRecoveryNote = undefined;
    }
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1;
    const threshold = this.options.breakerThreshold ?? 3;
    if (this.consecutiveFailures >= threshold) {
      this.breakerOpenUntil = Date.now() + (this.options.breakerCooldownMs ?? 30_000);
      this.pendingRecoveryNote = '（刚才服务卡了一下，现在好了，可以继续问我啦～）';
    }
  }
}
