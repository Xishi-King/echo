import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config/env.js';
import { buildUserPrompt, SYSTEM_PROMPT } from '../src/llm/prompts.js';
import { createVisionProvider } from '../src/runtime/bot-runtime.js';
import type { OneBotMessageSegment } from '../src/onebot/types.js';
import { MockVisionProvider, type VisionProvider } from '../src/vision/vision-provider.js';
import { createTextTestHarness } from './helpers/test-harness.js';

class BrokenVision implements VisionProvider {
  public async describeImage(): Promise<string> {
    throw new Error('vision provider down');
  }
}

class LabelledVision implements VisionProvider {
  public readonly calls: string[] = [];

  public async describeImage(): Promise<string> {
    this.calls.push('called');
    return '一张白板照片，上面写着 Lesson 3 的三个单词。';
  }
}

function imageEvent(
  messageId: string,
  withText?: string,
): Parameters<ReturnType<typeof createTextTestHarness>['router']['handlePayload']>[0] {
  const message: OneBotMessageSegment[] = [];
  if (withText) message.push({ type: 'text', data: { text: withText } });
  message.push({ type: 'image', data: { file: 'board.png' } });
  return {
    time: 1,
    self_id: '999',
    post_type: 'message',
    message_type: 'private',
    message_id: messageId,
    user_id: '10001',
    message,
  };
}

describe('阶段四：图片理解', () => {
  it('默认不把 mock 图片描述当成真的看见了图', () => {
    const mockOnly = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      BOT_QQ: '999',
      VISION_ENABLED: 'true',
      VISION_PROVIDER: 'mock',
    });
    expect(createVisionProvider(mockOnly)).toBeUndefined();

    const allowMock = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      BOT_QQ: '999',
      VISION_ENABLED: 'true',
      VISION_PROVIDER: 'mock',
      VISION_ALLOW_MOCK: 'true',
    });
    expect(createVisionProvider(allowMock)).toBeInstanceOf(MockVisionProvider);

    const disabled = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      BOT_QQ: '999',
      VISION_ENABLED: 'false',
      VISION_PROVIDER: 'mock',
      VISION_ALLOW_MOCK: 'true',
    });
    expect(createVisionProvider(disabled)).toBeUndefined();
  });

  it('读到图时把描述和文字问题一起交给模型', async () => {
    const vision = new LabelledVision();
    const harness = createTextTestHarness({ visionProvider: vision });

    const status = await harness.router.handlePayload(
      imageEvent('img-1', '这张图里是什么语法点？'),
    );

    expect(status).toBe('handled_text');
    expect(vision.calls).toHaveLength(1);
    expect(harness.llm.inputs[0]?.imageDescription).toContain('白板照片');
    expect(harness.llm.inputs[0]?.mediaUnavailable).toBe(false);

    const prompt = buildUserPrompt(harness.llm.inputs[0]!);
    expect(prompt).toContain('白板照片');
  });

  it('识别失败时只说这次没读到，不猜画面内容', async () => {
    const harness = createTextTestHarness({ visionProvider: new BrokenVision() });

    const status = await harness.router.handlePayload(imageEvent('img-2', '帮我看看这道题'));

    expect(status).toBe('handled_text');
    const description = harness.llm.inputs[0]?.imageDescription ?? '';
    expect(description).toContain('图片未成功读取或识别');
    expect(description).toContain('不得拿旁边的群消息冒充图片内容');
    expect(description).not.toContain('白板');
  });

  it('图片没读到时，prompt 明确说明这是本次失败而不是永久不能看图', () => {
    const prompt = buildUserPrompt({
      studentQuestion: '帮我看看',
      sourceType: 'private_text',
      knowledgeChunks: [],
      hasHighRelevance: false,
      conversationHistory: [],
      imageCount: 1,
      mediaUnavailable: true,
    });

    expect(prompt).toContain('这次图片没有成功读取');
    expect(prompt).toContain('不是永久不能看图');
    expect(prompt).toContain('不要猜画面');
  });

  it('没有看图能力时如实告知，不说“我看不到图片”这种永久结论', async () => {
    const harness = createTextTestHarness();

    const status = await harness.router.handlePayload(imageEvent('img-3'));
    const sent = harness.sender.sent.at(-1)?.text ?? '';

    expect(status).toBe('handled_unsupported');
    expect(sent).toContain('没读到');
    expect(sent).toContain('清晰点的原图');
    expect(sent).not.toContain('看不到图片');
  });

  it('系统提示要求结合上下文与图像内容，服务失败时不虚构', () => {
    expect(SYSTEM_PROMPT).toContain('图片');
    expect(SYSTEM_PROMPT).toMatch(/不要(?:猜|编造)|不得(?:猜|编造)/u);
  });
});
