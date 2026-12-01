import { describe, expect, it } from 'vitest';

import type { OneBotMessageSegment } from '../src/onebot/types.js';
import { createTextTestHarness } from './helpers/test-harness.js';

describe('emoji and sticker messages', () => {
  it('understands a QQ face and lets the AI reply', async () => {
    const harness = createTextTestHarness();
    const result = await harness.router.handlePayload({
      time: 1,
      self_id: '999',
      post_type: 'message',
      message_type: 'private',
      message_id: 'face-1',
      user_id: '10001',
      message: [{ type: 'face', data: { id: '178' } }],
    });

    expect(result).toBe('handled_text');
    expect(harness.sender.sent.at(-1)?.text).toBe('Mock course reply');
    expect(harness.llm.inputs[0]?.faceNames).toEqual(['撇嘴']);
  });

  it('understands a QQ face in a group @ message', async () => {
    const harness = createTextTestHarness();
    const result = await harness.router.handlePayload({
      time: 1,
      self_id: '999',
      post_type: 'message',
      message_type: 'group',
      message_id: 'group-face-1',
      user_id: '10001',
      group_id: '20002',
      message: [
        { type: 'at', data: { qq: '999' } },
        { type: 'face', data: { id: '74' } },
      ],
    });

    expect(result).toBe('handled_text');
    expect(harness.llm.inputs[0]?.faceNames).toEqual(['月亮']);
  });

  it('passes face names together with text', async () => {
    const harness = createTextTestHarness();
    const result = await harness.router.handlePayload({
      time: 1,
      self_id: '999',
      post_type: 'message',
      message_type: 'private',
      message_id: 'face-text-1',
      user_id: '10001',
      message: [
        { type: 'text', data: { text: '今天真开心' } },
        { type: 'face', data: { id: '21' } },
      ],
    });

    expect(result).toBe('handled_text');
    expect(harness.llm.inputs[0]?.studentQuestion).toBe('今天真开心');
    expect(harness.llm.inputs[0]?.faceNames).toEqual(['可爱']);
  });

  it('acknowledges a sticker image without a face id', async () => {
    const harness = createTextTestHarness();
    const result = await harness.router.handlePayload({
      time: 1,
      self_id: '999',
      post_type: 'message',
      message_type: 'private',
      message_id: 'image-1',
      user_id: '10001',
      message: [{ type: 'image', data: { file: 'sticker.png' } }],
    });

    expect(result).toBe('handled_unsupported');
    const sent = harness.sender.sent.at(-1);
    expect(sent?.text).toContain('没读到');
    expect(sent?.faceId).toBeUndefined();
  });

  it('keeps the plain notice for other unsupported content', async () => {
    const harness = createTextTestHarness();
    const result = await harness.router.handlePayload({
      time: 1,
      self_id: '999',
      post_type: 'message',
      message_type: 'private',
      message_id: 'video-1',
      user_id: '10001',
      message: [{ type: 'video', data: {} }] satisfies OneBotMessageSegment[],
    });

    expect(result).toBe('handled_unsupported');
    expect(harness.sender.sent.at(-1)?.text).toContain('目前支持文字和语音消息');
  });
});
