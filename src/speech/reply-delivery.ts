import { z } from 'zod';
import type { LlmInput } from '../llm/llm-provider.js';
import { HUMAN_CONFIRMATION_SENTINEL } from '../llm/prompts.js';

export type ReplyDelivery = 'text' | 'voice' | 'both';

const envelopeSchema = z
  .object({
    reply: z.string().trim().max(8000),
    delivery: z.enum(['text', 'voice', 'both']),
    shouldReply: z.boolean().optional(),
  })
  .refine((value) => value.shouldReply === false || value.reply.length > 0);

export function deliverySystemGuide(input: LlmInput): string {
  if (!input.deliveryControl) return '';
  return `\n本轮可以自主选择回复形式。只输出 JSON 对象，例如 ${input.deliveryControl.allowSilence ? '{"reply":"在呢，慢慢说。","delivery":"voice","shouldReply":true}。本轮JSON必须包含布尔值shouldReply，不能省略。' : '{"reply":"在呢，慢慢说。","delivery":"voice"}。'}delivery 只能是 text、voice、both 三个字符串之一，不得把多个选项拼成字符串。
默认建议：${input.deliveryControl.defaultMode}。对方发语音闲聊，优先 voice，正文用一两句口语，不附重复文字；普通文字聊天通常 text，只有发音、语气特别有帮助或对方想听时才 voice；音标、拼写、词组讲解需要保留可看的内容时用 both。不要每次两种都发。
当前是否只要文字：${input.deliveryControl.textOnly ? '是，必须 text' : '否'}。朗读长篇课文仍使用配套 APP，不新增整篇示范音频。
${input.deliveryControl.allowSilence ? '重要：这是群里没有 @ 或引用你的语音，不一定在问你。先结合当前群公开上下文判断是否在叫 Echo、明显接你刚才的话、明确向机器人提问，或明显是在做英语朗读/口语展示练习；明显的练习应当给简短反馈。老师讲课、解释单词给别的同学听、同学互聊或叫别人时不要插话。没有把握就只输出 {"reply":"","delivery":"text","shouldReply":false}。确实应当回答时，输出 {"reply":"你的实际回复","delivery":"text","shouldReply":true}。不要因为能识别语音就把每条语音都当成自己的问题。' : ''}
说话自然，直接接话，不解释你怎么选形式，不讲开关或命令。简单闲聊通常 1～2 句，不强行共情分析，不每句哈哈，不硬扯英语。不要把通知当成要你亲自完成的任务，不承诺交作业、签到或做未执行的事。
原有安全规则不变。若触发原转人工规则，也必须输出 JSON：{"reply":"${HUMAN_CONFIRMATION_SENTINEL}","delivery":"text"}，不要输出裸标记。JSON 内的 reply 是可见内容，不能包含系统说明。`;
}

export function parseDeliveryEnvelope(text: string): {
  text: string;
  delivery?: ReplyDelivery;
  shouldReply?: boolean;
} {
  const cleaned = text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gu, '');
  let raw: unknown;
  try {
    raw = JSON.parse(cleaned);
  } catch {
    if (/^\s*\{\s*"(?:reply|delivery)"\s*:/u.test(cleaned)) {
      throw new Error('Invalid reply delivery envelope');
    }
    return { text };
  }
  const parsed = envelopeSchema.safeParse(raw);
  if (parsed.success)
    return {
      text: parsed.data.reply,
      delivery: parsed.data.delivery,
      ...(parsed.data.shouldReply === undefined ? {} : { shouldReply: parsed.data.shouldReply }),
    };
  if (
    raw &&
    typeof raw === 'object' &&
    'reply' in raw &&
    typeof raw.reply === 'string' &&
    raw.reply.trim()
  ) {
    return { text: raw.reply.trim() };
  }
  if (raw && typeof raw === 'object') {
    throw new Error('Invalid reply delivery envelope');
  }
  return { text };
}
