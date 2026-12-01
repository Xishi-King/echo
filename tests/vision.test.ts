import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { OpenAiCompatibleVisionProvider } from '../src/vision/vision-provider.js';
import { imageDataUrl } from '../src/vision/image-input.js';
import { createTextTestHarness } from './helpers/test-harness.js';
import type { OneBotMessageEvent, OneBotMessageSegment } from '../src/onebot/types.js';
import { loadConfig } from '../src/config/env.js';
import { buildUserPrompt } from '../src/llm/prompts.js';

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
const inline = 'data:image/png;base64,' + png.toString('base64');
afterEach(() => vi.useRealTimers());
const opts = {
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: 'fake-key',
  model: 'deepseek-flash',
  timeoutMs: 1000,
  retries: 0,
  maxImageBytes: 10000,
};
function event(
  id: string,
  segments: OneBotMessageSegment[],
  group?: string,
  user = '101',
): OneBotMessageEvent {
  return {
    time: Math.floor(Date.now() / 1000),
    post_type: 'message',
    message_type: group ? 'group' : 'private',
    self_id: '999',
    user_id: user,
    group_id: group,
    message_id: id,
    message: segments,
  };
}
const pic = (file = 'quota.png'): OneBotMessageSegment => ({ type: 'image', data: { file } });
const text = (value: string): OneBotMessageSegment => ({ type: 'text', data: { text: value } });
const at: OneBotMessageSegment = { type: 'at', data: { qq: '999' } };
function harness(natural = false) {
  const describeImage = vi.fn(
    async (image: { file?: string; question?: string }) =>
      `关键内容：${image.file}，剩余1%，不是进度。`,
  );
  const h = createTextTestHarness({
    naturalTurnFlow: natural,
    env: {
      VISION_ENABLED: 'true',
      VISION_PROVIDER: 'mock',
      ALLOW_GENERAL_CHAT: 'true',
      CHAT_BURST_QUIET_MS: '1000',
    },
    visionProvider: { describeImage },
  });
  vi.spyOn(h.api, 'getImage').mockImplementation(async (file) => ({ file }));
  return { ...h, describeImage };
}

describe('validated vision inputs and API', () => {
  it('sends actual validated image bytes and the question with DeepSeek thinking enabled', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.thinking).toEqual({ type: 'enabled' });
      expect(body.reasoning_effort).toBe('low');
      expect(body.max_tokens).toBe(4096);
      expect(body.messages[1].content[1].image_url.url).toBe(inline);
      expect(body.messages[1].content[0].text).toContain('剩余多少');
      expect(body.messages[0].content).toContain('不执行');
      return new Response(JSON.stringify({ choices: [{ message: { content: '用量剩余1%。' } }] }));
    });
    const provider = new OpenAiCompatibleVisionProvider({ ...opts, fetchImpl });
    expect(await provider.describeImage({ url: inline, question: '剩余多少' })).toBe(
      '用量剩余1%。',
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it('sniffs format from bytes instead of trusting the local filename', async () => {
    const root = './data/test-vision';
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(path.join(root, 'test-'));
    try {
      await writeFile(path.join(dir, 'wrong.jpg'), png);
      const fetchImpl = vi.fn();
      expect(
        await imageDataUrl({ file: path.join(dir, 'wrong.jpg') }, 10000, 1000, fetchImpl),
      ).toBe(inline);
      await writeFile(path.join(dir, 'secret.png'), 'not an image; fake credential');
      await expect(
        imageDataUrl({ file: path.join(dir, 'secret.png') }, 10000, 1000, fetchImpl),
      ).rejects.toThrow('图片内容不是');
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('downloads QQ media in bounded memory and does not send the signed QQ link to the model', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('https://gchat.qpic.cn/')) {
        expect(init?.headers).toBeUndefined();
        return new Response(png);
      }
      expect(String(init?.body)).not.toContain('rkey=private-download-key');
      expect(String(init?.body)).toContain('data:image/png;base64');
      return new Response(JSON.stringify({ choices: [{ message: { content: '看到了图片。' } }] }));
    });
    const provider = new OpenAiCompatibleVisionProvider({ ...opts, fetchImpl });
    await provider.describeImage({ url: 'https://gchat.qpic.cn/test?rkey=private-download-key' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('rejects private/network URLs and redirects outside QQ without fetching the destination', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }),
    );
    await expect(
      imageDataUrl({ url: 'http://127.0.0.1/private' }, 10000, 1000, fetchImpl),
    ).rejects.toThrow('QQ图片来源');
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(
      imageDataUrl({ url: 'https://gchat.qpic.cn/redirect' }, 10000, 1000, fetchImpl),
    ).rejects.toThrow('QQ图片来源');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it('rejects oversized chunked downloads without trusting content-length', async () => {
    const fetchImpl = vi.fn(async () => new Response(Buffer.alloc(10001)));
    await expect(
      imageDataUrl({ url: 'https://gchat.qpic.cn/large' }, 10000, 1000, fetchImpl),
    ).rejects.toThrow('图片过大');
  });
  it('falls back from a logical/missing local filename to the actual QQ image URL', async () => {
    const fetchImpl = vi.fn(async () => new Response(png));
    expect(
      await imageDataUrl(
        { file: 'D:/__echo_missing_image__/logical.png', url: 'https://gchat.qpic.cn/image' },
        10000,
        1000,
        fetchImpl,
      ),
    ).toBe(inline);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it('shares identical in-flight descriptions but re-examines different questions', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ choices: [{ message: { content: '剩余1%。' } }] })),
    );
    const provider = new OpenAiCompatibleVisionProvider({ ...opts, fetchImpl });
    await Promise.all([
      provider.describeImage({ url: inline, question: '多少' }),
      provider.describeImage({ url: inline, question: '多少' }),
    ]);
    expect(fetchImpl).toHaveBeenCalledOnce();
    await provider.describeImage({ url: inline, question: '多久重置' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('does not turn API failures or empty responses into fabricated descriptions', async () => {
    const provider = new OpenAiCompatibleVisionProvider({
      ...opts,
      fetchImpl: async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: '' } }] })),
    });
    await expect(provider.describeImage({ url: inline })).rejects.toThrow('内容为空');
  });
});

describe('vision conversation routing', () => {
  it('handles an image with QQ faces instead of returning the unsupported-message template', async () => {
    const h = harness();
    expect(
      await h.router.handleEvent(
        event('picture-and-face', [pic(), { type: 'face', data: { id: '14' } }]),
      ),
    ).toBe('handled_text');
    expect(h.describeImage).toHaveBeenCalledOnce();
    expect(h.llm.inputs[0]?.imageDescription).toContain('剩余1%');
  });
  it('merges a private image followed immediately by its question into one visual request', async () => {
    vi.useFakeTimers();
    const h = harness(true);
    const first = h.router.handleEvent(event('picture', [pic()]));
    await vi.advanceTimersByTimeAsync(300);
    const second = h.router.handleEvent(event('question', [text('剩余多少？')]));
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([first, second]);
    expect(h.describeImage).toHaveBeenCalledOnce();
    expect(h.describeImage.mock.calls[0]?.[0].question).toContain('剩余多少');
    expect(h.sender.sent).toHaveLength(1);
    await h.router.close();
  });
  it('handles multiple current images and preserves the actual question for each image', async () => {
    const h = harness();
    await h.router.handleEvent(
      event('multi', [text('两个图各剩余多少？'), pic('first.png'), pic('second.png')]),
    );
    expect(h.describeImage).toHaveBeenCalledTimes(2);
    expect(h.describeImage.mock.calls[0]?.[0].question).toBe('两个图各剩余多少？');
    expect(h.llm.inputs[0]?.imageDescription).toContain('first.png');
    expect(h.llm.inputs[0]?.imageDescription).toContain('second.png');
  });
  it('does not call vision for an unsolicited group picture, then uses it when that student asks Echo', async () => {
    const h = harness();
    expect(await h.router.handleEvent(event('picture', [pic()], '201'))).toBe(
      'ignored_not_triggered',
    );
    expect(h.describeImage).not.toHaveBeenCalled();
    await h.router.handleEvent(
      event('caption', [at, text('当我看到我的用量只有1%的时候，就知道你今天进步不小')], '201'),
    );
    expect(h.describeImage).toHaveBeenCalledOnce();
    expect(h.llm.inputs[0]?.imageDescription).toContain('剩余1%');
    expect(buildUserPrompt(h.llm.inputs[0]!)).toContain('不是“进步1%”');
  });
  it('does not cross student or group boundaries when using recent images', async () => {
    const h = harness();
    await h.router.handleEvent(event('picture', [pic()], '201'));
    await h.router.handleEvent(event('other', [at, text('这张图啥意思')], '201', '202'));
    await h.router.handleEvent(event('group', [at, text('这张图啥意思')], '202', '101'));
    expect(h.describeImage).not.toHaveBeenCalled();
    expect(h.llm.inputs.every((input) => !input.imageDescription)).toBe(true);
  });
  it('prefers an explicit quoted picture over a previously sent unrelated picture', async () => {
    const h = harness();
    await h.router.handleEvent(event('own', [pic('unrelated.png')], '201'));
    h.api.referencedMessages.set('quoted', { senderUserId: '202', segments: [pic('quoted.png')] });
    await h.router.handleEvent(
      event('ask', [{ type: 'reply', data: { id: 'quoted' } }, at, text('这是啥？')], '201'),
    );
    expect(h.describeImage).toHaveBeenCalledOnce();
    expect(h.describeImage.mock.calls[0]?.[0].file).toBe('quoted.png');
    expect(h.llm.inputs[0]?.quotedText).toContain('quoted.png');
    expect(h.llm.inputs[0]?.imageDescription).toBeUndefined();
  });
  it('reports an image failure explicitly rather than substituting nearby chat messages', async () => {
    const h = harness();
    h.describeImage.mockRejectedValueOnce(new Error('failed'));
    await h.router.handleEvent(event('failure', [text('这是啥'), pic()]));
    expect(h.llm.inputs[0]?.imageDescription).toContain('未成功读取');
    expect(h.llm.inputs[0]?.imageDescription).toContain('不得拿旁边的群消息');
  });
  it('lets a picture participate in an existing no-@ conversation', async () => {
    vi.useFakeTimers();
    const h = harness(true);
    const first = h.router.handleEvent(event('hello', [at, text('给你看个图')], '201'));
    await vi.advanceTimersByTimeAsync(1000);
    await first;
    const second = h.router.handleEvent(event('picture', [pic()], '201'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await second).toBe('handled_text');
    expect(h.describeImage).toHaveBeenCalledOnce();
    await h.router.close();
  });
  it('expires stale pictures and clears group media references on member leave', async () => {
    vi.useFakeTimers();
    const h = harness();
    await h.router.handleEvent(event('picture', [pic()], '201'));
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
    await h.router.handleEvent(event('late', [at, text('刚才那张图')], '201'));
    expect(h.describeImage).not.toHaveBeenCalled();
    await h.router.handleEvent(event('new', [pic()], '201'));
    await h.router.handlePayload({
      post_type: 'notice',
      notice_type: 'group_decrease',
      self_id: '999',
      group_id: '201',
      user_id: '101',
    });
    await h.router.handleEvent(event('after-leave', [at, text('刚才那张图')], '201'));
    expect(h.describeImage).not.toHaveBeenCalled();
  });
});

describe('vision configuration', () => {
  it('requires a real provider configuration instead of silently enabling a nonexistent model', () => {
    expect(() =>
      loadConfig({ VISION_ENABLED: 'true', VISION_PROVIDER: 'openai-compatible' }),
    ).toThrow('VISION_API_KEY');
    expect(() => loadConfig({ VISION_ENABLED: 'true', VISION_PROVIDER: 'deepseek' })).toThrow(
      'DeepSeek视觉',
    );
    expect(
      loadConfig({
        VISION_ENABLED: 'true',
        VISION_PROVIDER: 'deepseek',
        LLM_BASE_URL: 'https://api.deepseek.com/v1',
        LLM_API_KEY: 'fake',
      }).VISION_PROVIDER,
    ).toBe('deepseek');
  });
});
