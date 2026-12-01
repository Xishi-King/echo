import { createHash } from 'node:crypto';
import {
  appendFileSync,
  constants,
  copyFileSync,
  mkdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { OpenAiCompatibleProvider } from '../llm/openai-compatible-provider.js';
import { llmUsageLogger } from '../logging/llm-usage.js';
import { OpenAiCompatibleVisionProvider } from '../vision/vision-provider.js';
import { EchoLifeAgent } from './echo-life-agent.js';

const itemSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9_-]{1,64}$/u),
    kind: z.enum(['post', 'signature']),
    text: z.string().trim().min(1).max(500),
    rewrite: z.boolean().default(false),
    approved: z.boolean().default(false),
  })
  .strict();
const configSchema = z
  .object({
    mode: z.enum(['off', 'preview', 'live', 'autonomous']).default('off'),
    allowSignatureWrite: z.boolean().default(false),
    archiveDir: z.string().trim().min(1).optional(),
    items: z.array(itemSchema).max(80).default([]),
  })
  .strict()
  .superRefine(({ items }, context) => {
    if (new Set(items.map((item) => item.id)).size !== items.length)
      context.addIssue({ code: 'custom', message: '素材 ID 不能重复' });
  });
type LifePlan = z.infer<typeof configSchema>;
type Item = z.infer<typeof itemSchema>;
type LifeResult = 'preview' | 'skipped' | 'verified' | 'acknowledged' | 'failed' | 'uncertain';
interface LifeTrace {
  at: number;
  id: string;
  kind: Item['kind'];
  result: LifeResult;
  text?: string;
  receipt?: string;
}
type Gateway = Pick<LifeGateway, 'confirmAccount' | 'publishPost' | 'changeSignature'>;
const HOUR = 60 * 60 * 1000;
const cooldown = { post: 3 * 24 * HOUR, signature: 7 * 24 * HOUR };

function safeText(raw: string, kind: Item['kind']): string | undefined {
  const value = raw.trim();
  const length = [...value].length;
  if (length === 0 || length > (kind === 'signature' ? 28 : 180)) return;
  if (/[\r\n\p{Cc}\p{Cf}]|https?:|www\.|[@＠]|\d{5,}|\[CQ:/iu.test(value)) return;
  return value;
}

const envelope = z.object({ status: z.literal('ok'), retcode: z.literal(0), data: z.unknown() });
export class LifeGateway {
  constructor(
    private readonly options: {
      baseUrl: string;
      token?: string;
      fetchImpl?: typeof fetch;
    },
  ) {
    const url = new URL(options.baseUrl);
    if (
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw Error('生活模式仅连接本机 OneBot');
  }

  private async call(
    action: string,
    data: Record<string, unknown>,
    timeoutMs = 8000,
  ): Promise<unknown> {
    const response = await (this.options.fetchImpl ?? fetch)(
      this.options.baseUrl.replace(/\/$/u, '') + '/' + action,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.options.token ? { authorization: 'Bearer ' + this.options.token } : {}),
        },
        body: JSON.stringify(data),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!response.ok) throw Error('生活模式未收到成功回执');
    return envelope.parse(await response.json()).data;
  }

  async confirmAccount(expected: string): Promise<boolean> {
    const status = z
      .object({ online: z.literal(true), good: z.literal(true) })
      .safeParse(await this.call('get_status', {}));
    if (!status.success) return false;
    const account = z
      .object({ user_id: z.union([z.string(), z.number().int()]) })
      .parse(await this.call('get_login_info', {}));
    return String(account.user_id) === expected;
  }

  async publishPost(text: string, image?: string): Promise<string> {
    const published = z.object({ tid: z.string().regex(/^[a-f0-9]{24}$/iu) }).parse(
      await this.call(
        'send_qzone_msg',
        {
          content: text,
          ugc_right: 1,
          ...(image ? { images: [image] } : {}),
        },
        image ? 25_000 : 8000,
      ),
    );
    const list = z
      .object({ msglist: z.array(z.object({ tid: z.string() })) })
      .parse(await this.call('get_qzone_msg_list', { pos: 0, num: 10 }));
    if (!list.msglist.some((row) => row.tid === published.tid))
      throw Error('空间写入未查回，不重发');
    return published.tid;
  }

  async changeSignature(text: string): Promise<void> {
    z.object({})
      .strict()
      .parse(await this.call('set_self_longnick', { long_nick: text }));
  }

  async changeProfileNote(text: string): Promise<void> {
    await this.call('set_qq_profile', { personal_note: text });
  }

  async changeAvatar(image: string): Promise<void> {
    if (!image.startsWith('base64://')) throw Error('头像必须是已核验的本地图片数据');
    await this.call('set_qq_avatar', { file: image }, 25_000);
  }
}

/** Runs on a curated local queue only; has no access to student, group or chat data. */
export class EchoLife {
  private busy?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly plan: LifePlan;
  private readonly db: DatabaseSync;
  constructor(
    private readonly options: {
      plan: unknown;
      dbPath: string;
      qq: string;
      gateway: Gateway;
      preview: (draft: { at: string; id: string; kind: Item['kind']; text: string }) => void;
      rewrite?: (item: Item) => Promise<string>;
      warn: () => void;
      now?: () => number;
      legacyDbPath?: string;
      trace?: (entry: LifeTrace) => void;
    },
  ) {
    this.plan = configSchema.parse(options.plan);
    if (this.plan.mode === 'autonomous') throw Error('自主模式使用 EchoLifeAgent');
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS echo_life_actions (
        mode TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL,
        at INTEGER NOT NULL, result TEXT NOT NULL, receipt TEXT,
        PRIMARY KEY(mode, id), UNIQUE(mode, kind, fingerprint)
      );`);
    if (options.legacyDbPath) {
      try {
        this.importHistory(options.legacyDbPath);
      } catch (error) {
        this.db.close();
        throw error;
      }
    }
  }

  private importHistory(file: string): void {
    if (
      path.resolve(file) === path.resolve(this.options.dbPath) ||
      !statSync(file, { throwIfNoEntry: false })?.isFile()
    )
      return;
    const legacy = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = legacy
        .prepare('SELECT mode,id,kind,fingerprint,at,result,receipt FROM echo_life_actions')
        .all();
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO echo_life_actions (mode,id,kind,fingerprint,at,result,receipt) VALUES (?,?,?,?,?,?,?)',
      );
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of rows)
          insert.run(
            row.mode ?? null,
            row.id ?? null,
            row.kind ?? null,
            row.fingerprint ?? null,
            row.at ?? null,
            row.result ?? null,
            row.receipt ?? null,
          );
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      legacy.close();
    }
  }

  start(): void {
    if (this.plan.mode === 'off' || this.timer || this.closed) return;
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref();
  }

  tick(): Promise<void> {
    if (this.closed || this.plan.mode === 'off') return Promise.resolve();
    if (this.busy) return this.busy;
    this.busy = this.run()
      .catch(() => this.options.warn())
      .finally(() => {
        this.busy = undefined;
      });
    return this.busy;
  }

  private async run(): Promise<void> {
    const now = this.options.now?.() ?? Date.now();
    const hour = new Date(now + 8 * HOUR).getUTCHours();
    const mode = this.plan.mode;
    if (hour < 19 || hour >= 22) return;
    for (const kind of ['post', 'signature'] as const) {
      if (
        this.closed ||
        (mode === 'live' && kind === 'signature' && !this.plan.allowSignatureWrite)
      )
        continue;
      const candidates = this.plan.items.filter(
        (item) =>
          item.kind === kind &&
          (mode !== 'live' || (item.approved && !item.rewrite)) &&
          (!item.rewrite || this.options.rewrite !== undefined),
      );
      for (const item of candidates) {
        const text = safeText(item.text, kind);
        if (!text) continue;
        const fingerprint = createHash('sha256').update(text.normalize('NFKC')).digest('hex');
        const used = this.db
          .prepare(
            'SELECT 1 FROM echo_life_actions WHERE mode=? AND (id=? OR (kind=? AND (fingerprint=? OR at>?)))',
          )
          .get(mode, item.id, kind, fingerprint, now - cooldown[kind]);
        if (used) continue;
        if (mode === 'live' && !(await this.options.gateway.confirmAccount(this.options.qq)))
          return;
        if (this.closed) return;
        const claim = this.db
          .prepare(
            `INSERT OR IGNORE INTO echo_life_actions
          SELECT ?,?,?,?,?, 'claimed',NULL WHERE NOT EXISTS(
            SELECT 1 FROM echo_life_actions WHERE mode=? AND kind=? AND at>?
          )`,
          )
          .run(mode, item.id, kind, fingerprint, now, mode, kind, now - cooldown[kind]);
        if (!claim.changes) continue;
        const finish = (result: LifeResult, body?: string, receipt?: string) => {
          this.db
            .prepare('UPDATE echo_life_actions SET result=?,receipt=? WHERE mode=? AND id=?')
            .run(result, receipt ?? null, mode, item.id);
          try {
            this.options.trace?.({ at: now, id: item.id, kind, result, text: body, receipt });
          } catch {
            this.options.warn();
          }
        };
        try {
          if (mode === 'preview') {
            const proposed = item.rewrite ? await this.options.rewrite!(item) : text;
            const draft = safeText(proposed, kind);
            if (!draft || draft === '跳过' || this.closed) {
              finish('skipped');
            } else {
              this.options.preview({
                at: new Date(now).toISOString(),
                id: item.id,
                kind,
                text: draft,
              });
              finish('preview', draft);
            }
          } else if (kind === 'post') {
            finish('verified', text, await this.options.gateway.publishPost(text));
          } else {
            await this.options.gateway.changeSignature(text);
            finish('acknowledged', text);
          }
        } catch {
          finish(mode === 'live' ? 'uncertain' : 'failed', mode === 'live' ? text : undefined);
          this.options.warn();
        }
        break;
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    await this.busy;
    this.db.close();
  }
}

function readBounded(filePath: string, maxBytes: number): string {
  const file = statSync(filePath);
  if (!file.isFile() || file.size > maxBytes) throw Error('生活档案文件不符合大小限制');
  return readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '');
}

export function startEchoLife(
  config: AppConfig,
  logger: FastifyBaseLogger,
): EchoLife | EchoLifeAgent | undefined {
  if (config.QQ_TRANSPORT !== 'onebot' || !/^\d{5,12}$/u.test(config.BOT_QQ ?? '')) return;
  const dir = path.resolve('data');
  const warn = () => logger.warn('Echo 生活模式检查或发送未确认；不自动重复发布');
  try {
    const planPath = path.join(dir, 'echo-life.json');
    const file = statSync(planPath, { throwIfNoEntry: false });
    if (!file) return;
    if (!file.isFile() || file.size > 64 * 1024) throw Error('生活模式配置无效');
    const local = configSchema.parse(JSON.parse(readBounded(planPath, 64 * 1024)));
    if (local.mode === 'off') return;
    const dirArchive = local.archiveDir ? path.resolve(local.archiveDir) : dir;
    const fixedArchive = dirArchive !== dir;
    if (local.mode === 'autonomous') {
      if (
        !fixedArchive ||
        config.LLM_PROVIDER !== 'openai-compatible' ||
        new URL(config.LLM_BASE_URL).origin !== 'https://api.deepseek.com' ||
        !config.LLM_API_KEY
      )
        throw Error('自主模式需要固定生活档案与 DeepSeek 接入');
      mkdirSync(dirArchive, { recursive: true });
      const provider = new OpenAiCompatibleProvider({
        reasoningEffort: config.LLM_REASONING_EFFORT,
        thinkingMinTokens: config.LLM_THINKING_MIN_TOKENS,
        onUsage: llmUsageLogger(logger),
        purpose: 'life.autonomous',
        baseUrl: config.LLM_BASE_URL,
        apiKey: config.LLM_API_KEY,
        model: 'deepseek-flash',
        timeoutMs: Math.min(config.LLM_TIMEOUT_MS, 15_000),
        maxTokens: 1500,
        temperature: 0.75,
        retries: 0,
        maxConcurrentCalls: 1,
        botName: config.BOT_NAME,
      });
      const vision = new OpenAiCompatibleVisionProvider({
        reasoningEffort: config.LLM_REASONING_EFFORT,
        thinkingMinTokens: config.LLM_THINKING_MIN_TOKENS,
        onUsage: llmUsageLogger(logger),
        purpose: 'life.vision',
        baseUrl: config.LLM_BASE_URL,
        apiKey: config.LLM_API_KEY,
        model: 'deepseek-flash',
        timeoutMs: Math.min(config.VISION_TIMEOUT_MS, 15_000),
        retries: 0,
        maxImageBytes: 3 * 1024 * 1024,
      });
      const agent = new EchoLifeAgent({
        dbPath: path.join(dirArchive, 'echo-life.db'),
        qq: config.BOT_QQ!,
        gateway: new LifeGateway({
          baseUrl: config.ONEBOT_HTTP_BASE_URL,
          token: config.ONEBOT_ACCESS_TOKEN,
        }),
        provider,
        vision,
        allowSignatureWrite: local.allowSignatureWrite,
        memory: () => {
          const file = path.join(dirArchive, '生活记忆.md');
          return statSync(file, { throwIfNoEntry: false })?.isFile() ? readBounded(file, 8192) : '';
        },
        trace: (entry) => {
          const kind: Record<string, string> = {
            decision: '决定',
            post: '说说',
            signature: '签名',
            profile_note: '个人说明',
            avatar: '头像',
          };
          const status: Record<string, string> = {
            planned: '决定行动',
            rest: '决定不发',
            verified: '已发布并查回',
            acknowledged: '收到网关回执',
            skipped: '跳过',
            uncertain: '结果未确认，不重发',
          };
          appendFileSync(
            path.join(dirArchive, '生活轨迹.txt'),
            [
              entry.at,
              kind[entry.kind],
              status[entry.result],
              entry.text,
              entry.source,
              entry.receipt,
              entry.nextAt ? '下次自选检查 ' + entry.nextAt : undefined,
            ]
              .filter(Boolean)
              .join('｜') + '\n',
            'utf8',
          );
        },
        warn: (stage) => logger.warn({ stage }, 'Echo 自主生活本轮有步骤未完成；不重复写入'),
      });
      agent.start();
      logger.info(
        { lifeMode: 'autonomous', publicPosts: true, signatureWrite: local.allowSignatureWrite },
        'Echo 自主生活已启动',
      );
      return agent;
    }
    const draftFile = path.join(
      dirArchive,
      fixedArchive ? '草稿.jsonl' : 'echo-life-preview.jsonl',
    );
    let memory = '';
    if (fixedArchive) {
      mkdirSync(dirArchive, { recursive: true });
      const memoryPath = path.join(dirArchive, '生活记忆.md');
      if (statSync(memoryPath, { throwIfNoEntry: false }))
        memory = readBounded(memoryPath, 8192).trim();
      const oldDraft = path.join(dir, 'echo-life-preview.jsonl');
      if (
        statSync(oldDraft, { throwIfNoEntry: false })?.isFile() &&
        !statSync(draftFile, { throwIfNoEntry: false })
      )
        copyFileSync(oldDraft, draftFile, constants.COPYFILE_EXCL);
    }
    const plan = fixedArchive
      ? configSchema.parse({
          ...local,
          items: JSON.parse(
            readBounded(path.join(dirArchive, '生活素材.json'), 64 * 1024),
          ) as unknown,
        })
      : local;
    const provider =
      plan.mode === 'preview' &&
      plan.items.some((item) => item.rewrite) &&
      config.LLM_PROVIDER === 'openai-compatible' &&
      new URL(config.LLM_BASE_URL).hostname === 'api.deepseek.com'
        ? new OpenAiCompatibleProvider({
            reasoningEffort: config.LLM_REASONING_EFFORT,
            thinkingMinTokens: config.LLM_THINKING_MIN_TOKENS,
            onUsage: llmUsageLogger(logger),
            purpose: 'life.rewrite',
            baseUrl: config.LLM_BASE_URL,
            apiKey: config.LLM_API_KEY!,
            model: config.LLM_MODEL!,
            timeoutMs: Math.min(config.LLM_TIMEOUT_MS, 12000),
            maxTokens: 200,
            temperature: 0.7,
            retries: 0,
            maxConcurrentCalls: 1,
            botName: config.BOT_NAME,
          })
        : undefined;
    const life = new EchoLife({
      plan,
      dbPath: path.join(dirArchive, 'echo-life.db'),
      legacyDbPath: fixedArchive ? path.join(dir, 'echo-life.db') : undefined,
      qq: config.BOT_QQ!,
      gateway: new LifeGateway({
        baseUrl: config.ONEBOT_HTTP_BASE_URL,
        token: config.ONEBOT_ACCESS_TOKEN,
      }),
      warn,
      preview: (draft) => appendFileSync(draftFile, JSON.stringify(draft) + '\n', 'utf8'),
      trace: fixedArchive
        ? (entry) => {
            const clock = new Date(entry.at + 8 * HOUR)
              .toISOString()
              .slice(0, 19)
              .replace('T', ' ');
            const status: Record<LifeResult, string> = {
              preview: '仅草稿，未发送',
              skipped: '已跳过',
              verified: '说说已查回',
              acknowledged: '签名获网关回执',
              failed: '草稿失败',
              uncertain: '结果未确认，不重发',
            };
            appendFileSync(
              path.join(dirArchive, '生活轨迹.txt'),
              `${clock} +08:00｜${entry.kind === 'post' ? '说说' : '签名'}｜${status[entry.result]}｜${entry.id}${entry.text ? '｜' + entry.text : ''}${entry.receipt ? '｜' + entry.receipt : ''}\n`,
              'utf8',
            );
          }
        : undefined,
      rewrite:
        provider &&
        (async (item) =>
          (
            await provider.generateReply({
              studentQuestion: item.text,
              sourceType: 'private_text',
              knowledgeChunks: [],
              hasHighRelevance: false,
              conversationHistory: [],
              systemPromptOverride:
                '你是Echo。只用提供的可公开素材，改写成一段自然短句。不要捏造经历，不写姓名、个人资料、班级、成绩、广告或链接。只输出一行正文；没有值得写的就输出「跳过」。',
              userPromptOverride: JSON.stringify({
                kind: item.kind,
                material: item.text,
                ...(memory ? { echoLifeMemory: memory } : {}),
              }),
            })
          ).text),
    });
    life.start();
    logger.info(
      {
        lifeMode: plan.mode,
        signatureWrite: plan.mode === 'live' && plan.allowSignatureWrite,
        fixedArchive,
      },
      'Echo 生活模式已启动',
    );
    return life;
  } catch {
    warn();
    return;
  }
}
