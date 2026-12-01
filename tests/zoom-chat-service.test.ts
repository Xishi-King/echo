import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { ZoomChatService } from '../src/admin/zoom-chat-service.js';

describe('ZoomChatService', () => {
  it('parses Zoom chat files and refreshes changed files', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'echo-zoom-chat-'));
    try {
      const meeting = path.join(root, '2026-10-05 14.07.32 教学演示会议室');
      await mkdir(meeting);
      const chat = path.join(meeting, 'chat.txt');
      await writeFile(
        chat,
        [
          '14:08:00\t  M1-9004示例甲 Leo : 1',
          '14:08:03\t  M1-9004示例甲 Leo : 我知道',
          '14:14:30\t  示例乙 Jake : hello',
        ].join('\n'),
        'utf8',
      );

      const service = new ZoomChatService(root);
      const sessions = await service.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({
        participantCount: 2,
        messageCount: 3,
        numericMessageCount: 1,
        textMessageCount: 2,
      });

      const detail = await service.getSession(sessions[0]!.id);
      expect(detail?.participants[0]).toMatchObject({ name: '示例甲 Leo', messageCount: 2 });
      expect(detail?.quietGaps).toHaveLength(1);

      await writeFile(
        chat,
        [
          '14:08:00\t  M1-9004示例甲 Leo : 1',
          '14:08:03\t  M1-9004示例甲 Leo : 我知道',
          '14:14:30\t  示例乙 Jake : hello',
          '14:14:35\t  示例乙 Jake : 2',
        ].join('\n'),
        'utf8',
      );
      expect((await service.listSessions())[0]!.messageCount).toBe(4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
