import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';

export interface ZoomChatMessage {
  time: string;
  timestamp: string;
  participant: string;
  originalParticipant: string;
  text: string;
  kind: 'numeric' | 'short' | 'text';
}

export interface ZoomParticipantStats {
  name: string;
  aliases: string[];
  messageCount: number;
  numericCount: number;
  textCount: number;
  firstMessageAt: string;
  lastMessageAt: string;
  activeMinutes: number;
}

export interface ZoomTimelineBucket {
  label: string;
  messageCount: number;
  participantCount: number;
}

export interface ZoomQuietGap {
  start: string;
  end: string;
  minutes: number;
}

export interface ZoomSessionSummary {
  id: string;
  folderName: string;
  hostName: string;
  startedAt: string;
  endedAt: string;
  durationMinutes: number;
  messageCount: number;
  participantCount: number;
  activeParticipantCount: number;
  numericMessageCount: number;
  textMessageCount: number;
  messagesPerMinute: number;
  filePath: string;
  fileUpdatedAt: string;
}

export interface ZoomSessionDetail extends ZoomSessionSummary {
  participants: ZoomParticipantStats[];
  timeline: ZoomTimelineBucket[];
  quietGaps: ZoomQuietGap[];
  messages: ZoomChatMessage[];
}

interface CachedSession {
  size: number;
  mtimeMs: number;
  detail: ZoomSessionDetail;
}

const CHAT_LINE = /^(\d{2}:\d{2}:\d{2})\s+(.+?)\s*:\s*(.*)$/;
const FOLDER_DATE = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2})\.(\d{2})\.(\d{2})\s*(.*)$/;

function round(value: number, digits = 1): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function normalizeParticipantName(value: string): string {
  return value
    .replace(/^M\d\s*[- ]?\s*\d{4}\s*[-—_:：]?\s*/i, '')
    .replace(/[（(](?:在上课|上课中|无法开摄像头[^）)]*)[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function classifyMessage(text: string): ZoomChatMessage['kind'] {
  const compact = text.replace(/\s+/g, '');
  if (/^[\d.,，。+-]+$/.test(compact)) return 'numeric';
  if (compact.length <= 2) return 'short';
  return 'text';
}

function dateFromParts(
  year: number,
  month: number,
  day: number,
  time: string,
  dayOffset: number,
): Date {
  const [hour, minute, second] = time.split(':').map(Number);
  return new Date(year, month - 1, day + dayOffset, hour, minute, second);
}

export class ZoomChatService {
  private readonly cache = new Map<string, CachedSession>();

  constructor(private readonly rootDir: string) {}

  async listSessions(): Promise<ZoomSessionSummary[]> {
    const files = await this.findChatFiles(this.rootDir);
    const details = await Promise.all(files.map((file) => this.loadSession(file)));
    const liveIds = new Set(details.map((detail) => detail.id));
    for (const id of this.cache.keys()) {
      if (!liveIds.has(id)) this.cache.delete(id);
    }
    return details
      .map(
        ({
          participants: _participants,
          timeline: _timeline,
          quietGaps: _quietGaps,
          messages: _messages,
          ...summary
        }) => summary,
      )
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async getSession(id: string): Promise<ZoomSessionDetail | undefined> {
    await this.listSessions();
    return this.cache.get(id)?.detail;
  }

  private async findChatFiles(directory: string): Promise<string[]> {
    const found: string[] = [];
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return found;
    }
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        found.push(...(await this.findChatFiles(fullPath)));
      } else if (entry.isFile() && entry.name.toLowerCase() === 'chat.txt') {
        found.push(fullPath);
      }
    }
    return found;
  }

  private async loadSession(filePath: string): Promise<ZoomSessionDetail> {
    const relativePath = path.relative(this.rootDir, filePath);
    const id = Buffer.from(relativePath, 'utf8').toString('base64url');
    const fileStat = await stat(filePath);
    const existing = this.cache.get(id);
    if (existing && existing.size === fileStat.size && existing.mtimeMs === fileStat.mtimeMs) {
      return existing.detail;
    }

    const folderName = path.basename(path.dirname(filePath));
    const folderMatch = FOLDER_DATE.exec(folderName);
    const fallbackDate = fileStat.birthtimeMs > 0 ? fileStat.birthtime : fileStat.mtime;
    const year = folderMatch ? Number(folderMatch[1]) : fallbackDate.getFullYear();
    const month = folderMatch ? Number(folderMatch[2]) : fallbackDate.getMonth() + 1;
    const day = folderMatch ? Number(folderMatch[3]) : fallbackDate.getDate();
    const hostName = folderMatch?.[7]?.trim() || folderName;
    const messages: ZoomChatMessage[] = [];
    let dayOffset = 0;
    let previousSeconds = -1;

    const lines = createInterface({
      input: createReadStream(filePath, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const rawLine of lines) {
      const line = rawLine.replace(/^\uFEFF/, '').trimEnd();
      const match = CHAT_LINE.exec(line);
      if (!match) continue;
      const time = match[1]!;
      const [hour = 0, minute = 0, second = 0] = time.split(':').map(Number);
      const seconds = hour * 3600 + minute * 60 + second;
      if (previousSeconds >= 0 && seconds + 6 * 3600 < previousSeconds) dayOffset += 1;
      previousSeconds = seconds;
      const originalParticipant = match[2]!.trim();
      const participant = normalizeParticipantName(originalParticipant) || originalParticipant;
      const text = match[3]!.trim();
      messages.push({
        time,
        timestamp: dateFromParts(year, month, day, time, dayOffset).toISOString(),
        participant,
        originalParticipant,
        text,
        kind: classifyMessage(text),
      });
    }

    const start = messages[0]
      ? new Date(messages[0].timestamp)
      : folderMatch
        ? new Date(
            year,
            month - 1,
            day,
            Number(folderMatch[4]),
            Number(folderMatch[5]),
            Number(folderMatch[6]),
          )
        : fallbackDate;
    const end = messages.at(-1) ? new Date(messages.at(-1)!.timestamp) : fileStat.mtime;
    const durationMinutes = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / 60_000));

    const participantMap = new Map<string, { aliases: Set<string>; messages: ZoomChatMessage[] }>();
    for (const message of messages) {
      const current = participantMap.get(message.participant) ?? {
        aliases: new Set(),
        messages: [],
      };
      current.aliases.add(message.originalParticipant);
      current.messages.push(message);
      participantMap.set(message.participant, current);
    }
    const participants: ZoomParticipantStats[] = [...participantMap.entries()]
      .map(([name, item]) => {
        const activeMinuteKeys = new Set(
          item.messages.map((message) => message.timestamp.slice(0, 16)),
        );
        return {
          name,
          aliases: [...item.aliases],
          messageCount: item.messages.length,
          numericCount: item.messages.filter((message) => message.kind === 'numeric').length,
          textCount: item.messages.filter((message) => message.kind === 'text').length,
          firstMessageAt: item.messages[0]!.timestamp,
          lastMessageAt: item.messages.at(-1)!.timestamp,
          activeMinutes: activeMinuteKeys.size,
        };
      })
      .sort((a, b) => b.messageCount - a.messageCount || a.name.localeCompare(b.name, 'zh-CN'));

    const bucketMap = new Map<string, { count: number; participants: Set<string> }>();
    for (const message of messages) {
      const messageDate = new Date(message.timestamp);
      messageDate.setMinutes(Math.floor(messageDate.getMinutes() / 5) * 5, 0, 0);
      const key = messageDate.toISOString();
      const bucket = bucketMap.get(key) ?? { count: 0, participants: new Set() };
      bucket.count += 1;
      bucket.participants.add(message.participant);
      bucketMap.set(key, bucket);
    }
    const timeline = [...bucketMap.entries()].map(([timestamp, bucket]) => ({
      label: new Date(timestamp).toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }),
      messageCount: bucket.count,
      participantCount: bucket.participants.size,
    }));

    const quietGaps: ZoomQuietGap[] = [];
    for (let index = 1; index < messages.length; index += 1) {
      const previousMessage = messages[index - 1]!;
      const currentMessage = messages[index]!;
      const previous = new Date(previousMessage.timestamp);
      const current = new Date(currentMessage.timestamp);
      const minutes = (current.getTime() - previous.getTime()) / 60_000;
      if (minutes >= 5) {
        quietGaps.push({
          start: previousMessage.timestamp,
          end: currentMessage.timestamp,
          minutes: round(minutes),
        });
      }
    }

    const numericMessageCount = messages.filter((message) => message.kind === 'numeric').length;
    const textMessageCount = messages.filter((message) => message.kind === 'text').length;
    const detail: ZoomSessionDetail = {
      id,
      folderName,
      hostName,
      startedAt: start.toISOString(),
      endedAt: end.toISOString(),
      durationMinutes,
      messageCount: messages.length,
      participantCount: participants.length,
      activeParticipantCount: participants.filter((participant) => participant.messageCount >= 3)
        .length,
      numericMessageCount,
      textMessageCount,
      messagesPerMinute: round(messages.length / durationMinutes, 2),
      filePath,
      fileUpdatedAt: fileStat.mtime.toISOString(),
      participants,
      timeline,
      quietGaps,
      messages,
    };
    this.cache.set(id, { size: fileStat.size, mtimeMs: fileStat.mtimeMs, detail });
    return detail;
  }
}
