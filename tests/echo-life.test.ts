import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { EchoLife, LifeGateway } from '../src/runtime/echo-life.js';

const time = Date.parse('2026-11-06T20:00:00+08:00');
const hour = 3600_000;
const day = 24 * hour;
const post = { id: 'p1', kind: 'post', text: '今天把小纸船折好了。', approved: true };
const sign = { id: 's1', kind: 'signature', text: '慢慢来也是进度。', approved: true };
const tid = '000000000000000000000001';

function fixture(plan: unknown, dbPath = ':memory:', legacyDbPath?: string) {
  let now = time;
  const gateway = {
    confirmAccount: vi.fn(async () => true),
    publishPost: vi.fn(async () => tid),
    changeSignature: vi.fn(async () => {}),
  };
  const preview = vi.fn();
  const trace = vi.fn();
  const rewrite = vi.fn(async () => '润色过的说说。');
  const warn = vi.fn();
  const life = new EchoLife({
    plan,
    dbPath,
    legacyDbPath,
    qq: '12345678',
    gateway,
    preview,
    trace,
    rewrite,
    warn,
    now: () => now,
  });
  return {
    life,
    gateway,
    preview,
    trace,
    rewrite,
    warn,
    set: (n: number) => {
      now = n;
    },
  };
}

describe('Echo local life mode', () => {
  it('defaults off, and skips quiet hours and empty queues without QQ or model calls', async () => {
    for (const [plan, at] of [
      [{ items: [{ ...post, rewrite: true }] }, time],
      [{ mode: 'preview', items: [{ ...post, rewrite: true }] }, time - 2 * hour],
      [{ mode: 'preview' }, time],
    ] as const) {
      const f = fixture(plan);
      f.set(at);
      try {
        await f.life.tick();
        expect(f.preview).not.toHaveBeenCalled();
        expect(f.gateway.confirmAccount).not.toHaveBeenCalled();
        expect(f.rewrite).not.toHaveBeenCalled();
      } finally {
        await f.life.close();
      }
    }
  });

  it('optionally rewrites curated notes for preview, but never talks to QQ', async () => {
    const f = fixture({ mode: 'preview', items: [{ ...post, rewrite: true }, sign] });
    try {
      await f.life.tick();
      await f.life.tick();
      expect(f.preview).toHaveBeenCalledTimes(2);
      expect(f.preview).toHaveBeenCalledWith(expect.objectContaining({ text: '润色过的说说。' }));
      expect(f.trace).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'post', result: 'preview', text: '润色过的说说。' }),
      );
      expect(f.rewrite).toHaveBeenCalledTimes(1);
      expect(f.gateway.confirmAccount).not.toHaveBeenCalled();
      expect(f.gateway.changeSignature).not.toHaveBeenCalled();
    } finally {
      await f.life.close();
    }
  });

  it('rejects unsafe or skipped model output and does not retry it every minute', async () => {
    for (const value of ['跳过', '请联系 12345678', 'https://example.com']) {
      const f = fixture({ mode: 'preview', items: [{ ...post, rewrite: true }] });
      f.rewrite.mockResolvedValue(value);
      try {
        await f.life.tick();
        await f.life.tick();
        expect(f.preview).not.toHaveBeenCalled();
        expect(f.rewrite).toHaveBeenCalledTimes(1);
      } finally {
        await f.life.close();
      }
    }
  });

  it('requires account match, approved exact text, and separate signature authorization', async () => {
    const f = fixture({
      mode: 'live',
      items: [
        { ...post, id: 'unapproved', approved: false },
        { ...post, id: 'ai', rewrite: true },
        { ...post, id: 'unsafe', text: '加 QQ 12345678' },
        post,
        sign,
      ],
    });
    try {
      f.gateway.confirmAccount.mockResolvedValueOnce(false);
      await f.life.tick();
      expect(f.gateway.publishPost).not.toHaveBeenCalled();
      await f.life.tick();
      expect(f.gateway.publishPost).toHaveBeenCalledExactlyOnceWith(post.text);
      expect(f.gateway.changeSignature).not.toHaveBeenCalled();
      expect(f.rewrite).not.toHaveBeenCalled();
    } finally {
      await f.life.close();
    }
  });

  it('applies independent three-day and seven-day cooldowns and never repeats the same text', async () => {
    const f = fixture({
      mode: 'live',
      allowSignatureWrite: true,
      items: [
        post,
        { ...post, id: 'duplicate' },
        { ...post, id: 'p2', text: '今天看云。' },
        sign,
        { ...sign, id: 's2', text: '今天也慢慢走。' },
      ],
    });
    try {
      await f.life.tick();
      f.set(time + 2 * day);
      await f.life.tick();
      expect(f.gateway.publishPost).toHaveBeenCalledTimes(1);
      expect(f.gateway.changeSignature).toHaveBeenCalledTimes(1);
      f.set(time + 3 * day);
      await f.life.tick();
      expect(f.gateway.publishPost).toHaveBeenLastCalledWith('今天看云。');
      expect(f.gateway.changeSignature).toHaveBeenCalledTimes(1);
      f.set(time + 7 * day);
      await f.life.tick();
      expect(f.gateway.publishPost).toHaveBeenCalledTimes(2);
      expect(f.gateway.changeSignature).toHaveBeenCalledTimes(2);
    } finally {
      await f.life.close();
    }
  });

  it('persists uncertain sends across a restart without sending again', async () => {
    const root = './data/demo-local-path';
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(path.join(root, 'test-'));
    const file = path.join(dir, 'state.db');
    try {
      const plan = { mode: 'live', items: [post] };
      const before = fixture(plan, file);
      try {
        before.gateway.publishPost.mockRejectedValue(Error('timeout'));
        await before.life.tick();
        expect(before.warn).toHaveBeenCalledTimes(1);
      } finally {
        await before.life.close();
      }
      const after = fixture(plan, file);
      try {
        after.set(time + 4 * day);
        await after.life.tick();
        expect(after.gateway.publishPost).not.toHaveBeenCalled();
      } finally {
        await after.life.close();
      }
    } finally {
      unlinkSync(file);
      rmdirSync(dir);
    }
  });
  it('imports the old ledger into a new directory without replaying a recorded action', async () => {
    const root = './data/demo-local-path';
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(path.join(root, 'migration-'));
    const oldFile = path.join(dir, 'old.db');
    const newFile = path.join(dir, 'new.db');
    try {
      const plan = { mode: 'live', items: [post] };
      const before = fixture(plan, oldFile);
      try {
        await before.life.tick();
        expect(before.trace).toHaveBeenCalledWith(
          expect.objectContaining({ result: 'verified', text: post.text, receipt: tid }),
        );
      } finally {
        await before.life.close();
      }
      const after = fixture(plan, newFile, oldFile);
      try {
        after.set(time + 7 * day);
        await after.life.tick();
        expect(after.gateway.publishPost).not.toHaveBeenCalled();
      } finally {
        await after.life.close();
      }
    } finally {
      unlinkSync(oldFile);
      unlinkSync(newFile);
      rmdirSync(dir);
    }
  });
});

describe('SnowLuma local HTTP adapter', () => {
  const ok = (data: unknown) => Response.json({ status: 'ok', retcode: 0, data });

  it('verifies the login and requests public visibility, requiring the post id to appear in readback', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(ok({ online: true, good: true }))
      .mockResolvedValueOnce(ok({ user_id: 12345678 }))
      .mockResolvedValueOnce(ok({ tid }))
      .mockResolvedValueOnce(ok({ msglist: [{ tid }] }))
      .mockResolvedValueOnce(ok({}));
    const gateway = new LifeGateway({ baseUrl: 'http://127.0.0.1:3000', fetchImpl });
    await expect(gateway.confirmAccount('12345678')).resolves.toBe(true);
    await expect(gateway.publishPost(post.text)).resolves.toBe(tid);
    await expect(gateway.changeSignature(sign.text)).resolves.toBeUndefined();
    expect(fetchImpl.mock.calls[2]?.[0]).toBe('http://127.0.0.1:3000/send_qzone_msg');
    const postBody = fetchImpl.mock.calls[2]?.[1]?.body;
    const signatureBody = fetchImpl.mock.calls[4]?.[1]?.body;
    if (typeof postBody !== 'string' || typeof signatureBody !== 'string')
      throw Error('Expected JSON request bodies');
    expect(JSON.parse(postBody)).toEqual({
      content: post.text,
      ugc_right: 1,
    });
    expect(JSON.parse(signatureBody)).toEqual({
      long_nick: sign.text,
    });
  });

  it('does not allow remote gateways or interpret missing verification as successful', async () => {
    expect(() => new LifeGateway({ baseUrl: 'https://example.com' })).toThrow();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(ok({ tid }))
      .mockResolvedValueOnce(ok({ msglist: [] }));
    const gateway = new LifeGateway({ baseUrl: 'http://localhost:3000', fetchImpl });
    await expect(gateway.publishPost(post.text)).rejects.toThrow('未查回');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
