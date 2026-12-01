import { describe, expect, it, vi } from 'vitest';
import type { LlmProvider } from '../src/llm/llm-provider.js';
import { EchoLifeAgent } from '../src/runtime/echo-life-agent.js';
import { findLifeImage } from '../src/runtime/life-image-search.js';

const now = Date.parse('2026-11-07T01:12:00+08:00');
const image = {
  bytes: Buffer.from('89504e470d0a1a0a', 'hex'),
  mime: 'image/png' as const,
  source: 'https://commons.wikimedia.org/wiki/File:Snow.png',
};

function fixture() {
  let current = now;
  const generateReply = vi.fn<LlmProvider['generateReply']>();
  const gateway = {
    confirmAccount: vi.fn(async () => true),
    publishPost: vi.fn(async (_text: string, _image?: string) => 'receipt'),
    changeSignature: vi.fn(async (_text: string) => {}),
    changeProfileNote: vi.fn(async (_text: string) => {}),
    changeAvatar: vi.fn(async (_image: string) => {}),
  };
  const trace = vi.fn(),
    warn = vi.fn();
  const search = vi.fn(async () => image),
    imageReview = vi.fn(async () => true);
  const agent = new EchoLifeAgent({
    dbPath: ':memory:',
    qq: '12345678',
    gateway,
    provider: { generateReply },
    memory: () => '公开的生活设定',
    now: () => current,
    trace,
    warn,
    search,
    imageReview,
  });
  function plan(actions: unknown[], nextCheckMinutes = 1, note = '') {
    generateReply.mockResolvedValue({
      provider: 'test',
      text: JSON.stringify({ actions, nextCheckMinutes, note }),
    });
  }
  return {
    agent,
    gateway,
    generateReply,
    trace,
    search,
    imageReview,
    warn,
    plan,
    set(t: number) {
      current = t;
    },
  };
}

describe('Echo autonomous life', () => {
  it('uses the model-selected wake-up time and allows rest without publishing', async () => {
    const f = fixture();
    try {
      f.plan([], 50, '今晚先不发。');
      await f.agent.tick();
      f.set(now + 49 * 60_000);
      await f.agent.tick();
      expect(f.generateReply).toHaveBeenCalledTimes(1);
      expect(f.gateway.publishPost).not.toHaveBeenCalled();
      expect(f.trace).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'decision', result: 'rest' }),
      );
      f.set(now + 50 * 60_000);
      await f.agent.tick();
      expect(f.generateReply).toHaveBeenCalledTimes(2);
    } finally {
      await f.agent.close();
    }
  });

  it('publishes different original decisions at night without old posting windows or cooldowns', async () => {
    const f = fixture();
    try {
      for (let i = 0; i < 6; i++) {
        f.set(now + i * 60_000);
        f.plan(Array.from({ length: 5 }, (_, j) => ({ kind: 'post', text: `小札记 ${i}-${j}。` })));
        await f.agent.tick();
      }
      expect(f.gateway.publishPost).toHaveBeenCalledTimes(30);
    } finally {
      await f.agent.close();
    }
  });

  it('selects a search query for a post or avatar, updates only own profile, and skips duplicate and sensitive writes', async () => {
    const f = fixture();
    try {
      const actions = [
        { kind: 'post', text: '喜欢窗外有雪的时候。', imageQuery: 'winter snow window' },
        { kind: 'signature', text: '今天也有自己的步调。' },
        { kind: 'profile_note', text: '不一定每句话都要接。' },
        { kind: 'avatar', imageQuery: 'winter lantern illustration' },
        { kind: 'post', text: '加我 12345678' },
      ];
      f.plan(actions);
      await f.agent.tick();
      f.set(now + 60_000);
      await f.agent.tick();
      const payload = 'base64://' + image.bytes.toString('base64');
      expect(f.gateway.publishPost).toHaveBeenCalledExactlyOnceWith(actions[0]!.text, payload);
      expect(f.gateway.changeAvatar).toHaveBeenCalledExactlyOnceWith(payload);
      expect(f.gateway.changeProfileNote).toHaveBeenCalledExactlyOnceWith(actions[2]!.text);
      expect(f.gateway.changeSignature).toHaveBeenCalledExactlyOnceWith(actions[1]!.text);
      expect(f.trace).toHaveBeenCalledWith(
        expect.objectContaining({ source: image.source, result: 'verified' }),
      );
    } finally {
      await f.agent.close();
    }
  });

  it('checks the account before action and never publishes a rejected image', async () => {
    const f = fixture();
    try {
      f.plan([
        { kind: 'post', text: '窗外的雪。', imageQuery: 'snow' },
        { kind: 'avatar', imageQuery: 'snow' },
      ]);
      f.gateway.confirmAccount.mockResolvedValueOnce(false);
      await f.agent.tick();
      expect(f.generateReply).not.toHaveBeenCalled();
      f.imageReview.mockResolvedValue(false);
      await f.agent.tick();
      expect(f.gateway.publishPost).not.toHaveBeenCalled();
      expect(f.gateway.changeAvatar).not.toHaveBeenCalled();
    } finally {
      await f.agent.close();
    }
  });
});

describe('public reusable images', () => {
  it('does not fetch disallowed licenses or off-origin URLs', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const row = (url: string, license: string) => ({
      imageinfo: [
        {
          url,
          descriptionurl: image.source,
          extmetadata: { LicenseShortName: { value: license } },
        },
      ],
    });
    const allowed = 'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a0/Snow.png/640px-Snow.png';
    fetchImpl
      .mockResolvedValueOnce(
        Response.json({
          query: {
            pages: [
              row('https://127.0.0.1/wikipedia/commons/a/a0/Snow.png', 'CC0'),
              row(allowed, 'CC BY-SA'),
              row(allowed, 'CC0'),
            ],
          },
        }),
      )
      .mockResolvedValueOnce(new Response(new Uint8Array(image.bytes)));
    await expect(findLifeImage('winter snow', fetchImpl)).resolves.toEqual(image);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[1]?.[0])).toBe(allowed);
    expect(fetchImpl.mock.calls[1]?.[1]?.redirect).toBe('error');
    await expect(findLifeImage('https://example.test/a.png', fetchImpl)).resolves.toBeUndefined();
  });
});
