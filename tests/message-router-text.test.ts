import { describe, expect, it, vi } from 'vitest';

import { LessonAliasIndex } from '../src/knowledge/lesson-aliases.js';
import type { KnowledgeChunk } from '../src/knowledge/types.js';
import type { OneBotMessageEvent } from '../src/onebot/types.js';
import { isGroupGreetingWithoutAt } from '../src/services/student-utility-responses.js';
import { MockVisionProvider } from '../src/vision/vision-provider.js';
import { createTextTestHarness } from './helpers/test-harness.js';

function privateTextEvent(messageId = 'p-1'): OneBotMessageEvent {
  return {
    time: 1_754_000_000,
    self_id: 999,
    post_type: 'message',
    message_type: 'private',
    message_id: messageId,
    user_id: 10001,
    message: [{ type: 'text', data: { text: 'procrastination 是什么意思？' } }],
  };
}

function groupTextEvent(
  messageId: string,
  message: OneBotMessageEvent['message'],
): OneBotMessageEvent {
  return {
    time: 1_754_000_000,
    self_id: 999,
    post_type: 'message',
    message_type: 'group',
    message_id: messageId,
    user_id: 10001,
    group_id: 20001,
    message,
  };
}

function m4RoyalFamilyChunk(): KnowledgeChunk {
  return {
    id: 'm4-lesson-3',
    content: '# M4 第3课：royal or family\n正文内容',
    metadata: {
      level: 'M4',
      lesson: '第3课',
      section: 'lesson_standard',
      type: 'teaching_markdown',
      version: 1,
      active: true,
      tags: [],
      sourceKind: 'course_text',
      priority: 1,
      audience: 'student',
      answerMode: 'quote',
      sourcePath: 'knowledge/M4/course-text/M4_第03课_royal or family_标准课堂Markdown.md',
    },
    score: 0,
  };
}

describe('OneBot text routing', () => {
  it('does not chat, archive, or call the model in a class frozen for closure; private chat remains available', async () => {
    const capture = vi.fn();
    const harness = createTextTestHarness({
      classOps: {
        capture,
        handleAdmin: async () => false,
        isClosureFrozenGroup: () => true,
        close: async () => undefined,
      },
    });
    const result = await harness.router.handleEvent(groupTextEvent('frozen-group', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '帮我解释这个单词' } },
    ]));
    expect(result).toBe('ignored_not_triggered');
    expect(capture).not.toHaveBeenCalled();
    expect(harness.llm.callCount).toBe(0);
    expect(harness.sender.sent).toHaveLength(0);
    expect(harness.repository.messages.size).toBe(0);
    expect(await harness.router.handleEvent(privateTextEvent('still-private'))).toBe('handled_text');
  });

  it('handles a private text message through processUserText', async () => {
    const harness = createTextTestHarness();

    const status = await harness.router.handleEvent(privateTextEvent());

    expect(status).toBe('handled_text');
    expect(harness.llm.callCount).toBe(1);
    expect(harness.llm.inputs[0]?.sourceType).toBe('private_text');
    expect(harness.sender.sent).toHaveLength(1);
    expect(harness.sender.sent[0]).toMatchObject({ userId: '10001', text: 'Mock course reply' });
    expect(harness.repository.messages.get('p-1')).toMatchObject({
      originalText: 'procrastination 是什么意思？',
      status: 'COMPLETED',
    });
  });

  it('ignores group temporary private messages instead of sending them into the group', async () => {
    const harness = createTextTestHarness();
    const event = privateTextEvent('temp-private-1');
    event.sub_type = 'group';
    event.group_id = 20001;
    event.message = [{ type: 'text', data: { text: '你是谁呀' } }];

    expect(await harness.router.handleEvent(event)).toBe('ignored_temporary');
    expect(harness.sender.sent).toHaveLength(0);
    expect(harness.llm.callCount).toBe(0);
  });

  it('handles group text only when the bot is mentioned and removes the at segment', async () => {
    const harness = createTextTestHarness();
    const event = groupTextEvent('g-1', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: ' procrastination 是什么意思？' } },
    ]);

    const status = await harness.router.handleEvent(event);

    expect(status).toBe('handled_text');
    expect(harness.llm.inputs[0]?.studentQuestion).toBe('procrastination 是什么意思？');
    expect(harness.llm.inputs[0]?.sourceType).toBe('group_text');
    expect(harness.sender.sent[0]).toMatchObject({ groupId: '20001', replyToMessageId: 'g-1' });
  });

  it('passes other @mentioned members to the model with their group card name', async () => {
    const harness = createTextTestHarness({
      groupMembers: {
        '20001': [
          { userId: '10001', nickname: '班主任', card: '超级爱你们的助教班主任姐姐~' },
          { userId: '1000000101', nickname: 'Ansel', card: '林小禾.Ansel' },
        ],
      },
    });
    const event = groupTextEvent('g-mention-other', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '来笑 ' } },
      { type: 'at', data: { qq: '1000000101' } },
      { type: 'text', data: { text: ' 他' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.llm.inputs[0]?.mentionedMembers).toEqual([
      { userId: '1000000101', displayName: '林小禾.Ansel' },
    ]);
    expect(harness.llm.inputs[0]?.mentionHint).toContain('林小禾.Ansel');
    expect(harness.llm.inputs[0]?.studentQuestion).toBe('来笑 他');
  });

  it('records non-triggered group text into the short-term group context', async () => {
    const harness = createTextTestHarness();
    const event = groupTextEvent('g-untriggered-context', [
      { type: 'text', data: { text: '你有男朋友吗就吵架' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('ignored_not_triggered');
    expect(harness.sender.sent).toHaveLength(0);
    expect(
      (await harness.groupContextService.getRecent('20001', 10)).some((entry) =>
        entry.text.includes('你有男朋友吗就吵架'),
      ),
    ).toBe(true);
  });

  it('uses group context and @mention info to understand who 她 refers to', async () => {
    const harness = createTextTestHarness({
      groupMembers: {
        '20001': [
          { userId: '10001', nickname: '班主任', card: '昔时～班主任' },
          {
            userId: '1000000102',
            nickname: 'Vivian',
            card: '爱大家的助教姐姐林小语Vivian～',
          },
        ],
      },
    });
    const vivianMessage = groupTextEvent('g-vivian-question', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '我跟男朋友吵架了怎么办' } },
    ]);
    vivianMessage.user_id = 1000000102;
    expect(await harness.router.handleEvent(vivianMessage)).toBe('handled_text');

    const kingSmallTalk = groupTextEvent('g-king-hi', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '哈哈' } },
    ]);
    expect(await harness.router.handleEvent(kingSmallTalk)).toBe('handled_text');

    const kingLaugh = groupTextEvent('g-king-laugh', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '给我笑她 ' } },
      { type: 'at', data: { qq: '1000000102' } },
    ]);
    expect(await harness.router.handleEvent(kingLaugh)).toBe('handled_text');

    const lastInput = harness.llm.inputs[2];
    expect(lastInput?.mentionedMembers).toEqual([
      { userId: '1000000102', displayName: '爱大家的助教姐姐林小语Vivian～' },
    ]);
    expect(lastInput?.mentionHint).toContain('爱大家的助教姐姐林小语Vivian～');
    expect(
      lastInput?.groupContext?.some((entry) => entry.text.includes('我跟男朋友吵架了怎么办')),
    ).toBe(true);
  });

  it('greetings mode replies to 你好 without @ but stays quiet for normal chat', async () => {
    const harness = createTextTestHarness({
      env: { GROUP_TEXT_REPLY_WITHOUT_AT: 'greetings' },
    });

    expect(
      await harness.router.handleEvent(
        groupTextEvent('g-greet-1', [{ type: 'text', data: { text: '你好' } }]),
      ),
    ).toBe('handled_text');
    expect(harness.sender.sent).toHaveLength(1);
    expect(harness.sender.sent[0]?.text.trim().length).toBeGreaterThan(0);

    expect(
      await harness.router.handleEvent(
        groupTextEvent('g-greet-2', [{ type: 'text', data: { text: '今晚吃什么' } }]),
      ),
    ).toBe('ignored_not_triggered');
    expect(harness.sender.sent).toHaveLength(1);
  });

  it('all mode replies to every group text without @', async () => {
    const harness = createTextTestHarness({
      env: { GROUP_TEXT_REPLY_WITHOUT_AT: 'all', ALLOW_GENERAL_CHAT: 'true' },
    });

    expect(
      await harness.router.handleEvent(
        groupTextEvent('g-all-1', [{ type: 'text', data: { text: '今晚吃什么' } }]),
      ),
    ).toBe('handled_text');
    expect(harness.sender.sent).toHaveLength(1);
  });

  it('answers voice capability questions without claiming it cannot receive voice', async () => {
    const harness = createTextTestHarness();
    const event = groupTextEvent('g-voice-capability', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '不能语音吗？' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.sender.sent[0]?.text).not.toContain('收不了');
    expect(harness.llm.inputs[0]?.turnHints?.join('\n')).toContain('能不能发语音');
    expect(harness.llm.callCount).toBe(1);
  });

  it('answers common learning/feature questions without handing off', async () => {
    const harness = createTextTestHarness();
    const event = groupTextEvent('g-how-to-learn', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '怎么练英语' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.sender.sent[0]?.text.trim().length).toBeGreaterThan(0);
    expect(harness.llm.inputs[0]?.turnHints?.join('\n')).toContain('练习方法');
    expect(harness.llm.callCount).toBe(1);
  });

  it('cleans up group memory when a member leaves the group', async () => {
    const cleaned: Array<[string, string]> = [];
    const harness = createTextTestHarness({
      onGroupMemberLeave: async (groupId, userId) => {
        cleaned.push([groupId, userId]);
      },
    });

    const status = await harness.router.handlePayload({
      post_type: 'notice',
      notice_type: 'group_decrease',
      self_id: 999,
      user_id: 12345,
      group_id: 20001,
    });
    expect(status).toBe('handled_notice');
    expect(cleaned).toEqual([['20001', '12345']]);
  });

  it('cleans up the whole group memory when the bot itself leaves the group', async () => {
    const cleaned: string[] = [];
    const harness = createTextTestHarness({
      onBotLeaveGroup: async (groupId) => {
        cleaned.push(groupId);
      },
    });

    const status = await harness.router.handlePayload({
      post_type: 'notice',
      notice_type: 'group_decrease',
      self_id: 999,
      user_id: 999,
      group_id: 20001,
    });
    expect(status).toBe('handled_notice');
    expect(cleaned).toEqual(['20001']);
  });

  it('introduces itself as a friend with the configured bot name', async () => {
    const harness = createTextTestHarness({
      env: { BOT_NAME: '小M' },
    });
    const event = groupTextEvent('g-whoami', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '你是谁' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.llm.inputs[0]?.botName).toBe('小M');
    expect(harness.llm.inputs[0]?.turnHints?.join('\n')).toContain('问你是谁');
    expect(harness.llm.callCount).toBe(1);
  });

  it('uses Echo as the default bot name', async () => {
    const harness = createTextTestHarness();
    const event = groupTextEvent('g-whoami-default', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '你叫什么' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.llm.inputs[0]?.botName).toBe('Echo');
  });

  it('shows a feature menu when asked 菜单', async () => {
    const harness = createTextTestHarness();
    const event = groupTextEvent('g-menu', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '菜单' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.sender.sent[0]?.text).not.toContain('【Echo 功能菜单】');
    expect(harness.llm.inputs[0]?.turnHints?.join('\n')).toContain('功能入口');
    expect(harness.llm.callCount).toBe(1);
  });

  it('replies to 菜单 without @ in greetings mode', async () => {
    const harness = createTextTestHarness({
      env: { GROUP_TEXT_REPLY_WITHOUT_AT: 'greetings' },
    });
    const event = groupTextEvent('g-menu-noat', [{ type: 'text', data: { text: '菜单' } }]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.sender.sent[0]?.text.trim().length).toBeGreaterThan(0);
    expect(harness.llm.inputs[0]?.turnHints?.join('\n')).toContain('功能入口');
    expect(harness.llm.callCount).toBe(1);
  });

  it('replies to @全体 announcements with a short assistant line', async () => {
    const harness = createTextTestHarness();
    const event = groupTextEvent('g-at-all', [
      { type: 'at', data: { qq: 'all' } },
      { type: 'text', data: { text: '今晚记得交日精进' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.llm.callCount).toBe(1);
    expect(harness.llm.inputs[0]?.atAll).toBe(true);
    expect(harness.sender.sent[0]).toMatchObject({
      groupId: '20001',
      replyToMessageId: 'g-at-all',
    });
  });

  it('ignores @全体 when the setting is disabled', async () => {
    const harness = createTextTestHarness({
      env: { GROUP_REPLY_AT_ALL: 'false' },
    });
    const event = groupTextEvent('g-at-all-off', [
      { type: 'at', data: { qq: 'all' } },
      { type: 'text', data: { text: '今晚记得交日精进' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('ignored_not_triggered');
    expect(harness.llm.callCount).toBe(0);
  });

  it('passes QQ秀 cards and images to the AI', async () => {
    const harness = createTextTestHarness();

    await harness.router.handlePayload({
      time: 1,
      self_id: '999',
      post_type: 'message',
      message_type: 'private',
      message_id: 'media-qqshow',
      user_id: '10001',
      message: [
        { type: 'text', data: { text: '看看我的QQ秀' } },
        { type: 'json', data: { data: JSON.stringify({ app: 'qqshow', desc: 'QQ秀卡片' }) } },
      ],
    });
    expect(harness.llm.inputs[0]?.specialCards).toEqual(['QQ秀']);

    await harness.router.handlePayload({
      time: 2,
      self_id: '999',
      post_type: 'message',
      message_type: 'private',
      message_id: 'media-image',
      user_id: '10001',
      message: [
        { type: 'text', data: { text: '看看我的照片' } },
        { type: 'image', data: { file: 'photo.png' } },
      ],
    });
    expect(harness.llm.inputs[1]?.imageCount).toBe(1);
  });

  it('describes images with the vision provider when enabled', async () => {
    const harness = createTextTestHarness({
      env: { VISION_ENABLED: 'true', VISION_PROVIDER: 'mock' },
      visionProvider: new MockVisionProvider(),
    });

    await harness.router.handlePayload({
      time: 1,
      self_id: '999',
      post_type: 'message',
      message_type: 'private',
      message_id: 'vision-text-image',
      user_id: '10001',
      message: [
        { type: 'text', data: { text: '看看我的照片' } },
        { type: 'image', data: { file: 'photo.png' } },
      ],
    });
    expect(harness.llm.inputs[0]?.imageDescription).toContain('图片');

    const imageOnly = await harness.router.handlePayload({
      time: 2,
      self_id: '999',
      post_type: 'message',
      message_type: 'private',
      message_id: 'vision-image-only',
      user_id: '10001',
      message: [{ type: 'image', data: { file: 'dog.png' } }],
    });
    expect(imageOnly).toBe('handled_text');
    expect(harness.llm.inputs[1]?.imageDescription).toContain('图片');
  });

  it('recognizes greeting-like messages for the no-@ mode', () => {
    expect(isGroupGreetingWithoutAt('你好')).toBe(true);
    expect(isGroupGreetingWithoutAt('hello')).toBe(true);
    expect(isGroupGreetingWithoutAt('在吗')).toBe(true);
    expect(isGroupGreetingWithoutAt('今晚吃什么')).toBe(false);
  });

  it('does not block casual English chat with the level restriction', async () => {
    const harness = createTextTestHarness({
      groupNames: { '20001': '暑期 M1-9003 Avery线上班' },
      lessonAliases: new LessonAliasIndex([m4RoyalFamilyChunk()]),
      env: { ALLOW_GENERAL_CHAT: 'true' },
    });
    const event = groupTextEvent('g-en-chat', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: 'Are you a boy or a girl?' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.sender.sent[0]?.text).not.toContain('M1 班级');
    expect(harness.llm.callCount).toBe(1);
  });

  it('still blocks explicit higher-level course questions in M1 groups', async () => {
    const harness = createTextTestHarness({
      groupNames: { '20001': '暑期 M1-9003 Avery线上班' },
      lessonAliases: new LessonAliasIndex([m4RoyalFamilyChunk()]),
      env: { ALLOW_GENERAL_CHAT: 'true' },
    });
    const event = groupTextEvent('g-en-restrict', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: 'family 课文讲了什么' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.sender.sent[0]?.text).not.toContain('M1 班级');
    expect(harness.llm.inputs[0]?.outOfLevel).toEqual({ requested: 'M4', ceiling: 'M1' });
    expect(harness.llm.callCount).toBe(1);
  });

  it('does not restrict word questions even when the word matches a higher-level lesson', async () => {
    const harness = createTextTestHarness({
      groupNames: { '20001': '暑期 M1-9003 Avery线上班' },
      lessonAliases: new LessonAliasIndex([m4RoyalFamilyChunk()]),
      env: { ALLOW_GENERAL_CHAT: 'true' },
    });
    const event = groupTextEvent('g-word-question', [
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: 'family 是什么意思' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.sender.sent[0]?.text).not.toContain('M1 班级');
    expect(harness.llm.callCount).toBe(1);
  });

  it('handles a group reply only when the quoted message belongs to the bot', async () => {
    const harness = createTextTestHarness();
    harness.api.referencedMessages.set('bot-old-message', { senderUserId: '999' });
    const event = groupTextEvent('g-quote', [
      { type: 'reply', data: { id: 'bot-old-message' } },
      { type: 'text', data: { text: 'Can you give me another example?' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.sender.sent).toHaveLength(1);
  });

  it('treats an empty quoted ping as a contextual social cue, not a fixed missing-question template', async () => {
    const harness = createTextTestHarness();
    harness.api.referencedMessages.set('bot-old-message', { senderUserId: '999' });
    const event = groupTextEvent('g-quote-empty', [
      { type: 'reply', data: { id: 'bot-old-message' } },
      { type: 'at', data: { qq: '999' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(harness.sender.sent).toHaveLength(1);
    expect(harness.llm.inputs[0]?.attentionOnly).toBe(true);
    expect(harness.sender.sent[0]?.text).not.toContain('接着问');
    expect(harness.sender.sent[0]?.text).not.toContain('目前支持文字和语音消息');
  });

  it('passes the quoted message text to the model for follow-ups', async () => {
    const harness = createTextTestHarness();
    harness.api.referencedMessages.set('bot-old-message', {
      senderUserId: '999',
      text: '第一句是 A: Oh, I am really sorry. Are you OK?',
    });
    const event = groupTextEvent('g-quote-text', [
      { type: 'reply', data: { id: 'bot-old-message' } },
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '这句话的音标是啥啊' } },
    ]);

    await harness.router.handleEvent(event);

    expect(harness.llm.inputs[0]?.quotedText).toContain('Oh, I am really sorry');
  });

  it('marks an unreadable quoted image and does not substitute unrelated group context', async () => {
    const harness = createTextTestHarness();
    harness.api.referencedMessages.set('quoted-image', {
      senderUserId: '10002',
      segments: [{ type: 'image', data: { file: 'quoted.png' } }],
    });
    const event = groupTextEvent('g-quoted-image', [
      { type: 'reply', data: { id: 'quoted-image' } },
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: '这是啥？' } },
    ]);

    await harness.router.handleEvent(event);

    expect(harness.llm.inputs[0]?.quotedText).toContain('没有开启图片识别');
    expect(harness.llm.inputs[0]?.quotedText).toContain('不要根据群聊历史猜测');
  });

  it('keeps quiet for ordinary group messages without at or bot reply', async () => {
    const harness = createTextTestHarness();
    const event = groupTextEvent('g-quiet', [
      { type: 'text', data: { text: 'Everyone, see you tomorrow.' } },
    ]);

    expect(await harness.router.handleEvent(event)).toBe('ignored_not_triggered');
    expect(harness.llm.callCount).toBe(0);
    expect(harness.sender.sent).toHaveLength(0);
  });

  it('does not process or reply to a duplicate message id twice', async () => {
    const harness = createTextTestHarness();
    const event = privateTextEvent('duplicate-1');

    expect(await harness.router.handleEvent(event)).toBe('handled_text');
    expect(await harness.router.handleEvent(event)).toBe('ignored_duplicate');
    expect(harness.llm.callCount).toBe(1);
    expect(harness.sender.sent).toHaveLength(1);
  });

  it('ignores messages sent by the bot itself', async () => {
    const harness = createTextTestHarness();
    const event = { ...privateTextEvent('self-1'), user_id: 999 };

    expect(await harness.router.handleEvent(event)).toBe('ignored_self');
    expect(harness.sender.sent).toHaveLength(0);
  });

  it('applies a per-user rate limit before calling the model again', async () => {
    const harness = createTextTestHarness({ userRateLimit: 1 });

    expect(await harness.router.handleEvent(privateTextEvent('rate-1'))).toBe('handled_text');
    expect(await harness.router.handleEvent(privateTextEvent('rate-2'))).toBe('rate_limited');
    expect(harness.llm.callCount).toBe(1);
    expect(harness.sender.sent[1]?.text).toContain('请稍等');
  });
});
