import {
  TeachingSiteClient,
  type TeachingSiteConfig,
  type TeachingSource,
} from './teaching-site-client.js';
import { DEFAULT_THRESHOLDS, parseThresholds, type PracticeThresholds } from './thresholds.js';
import { shanghaiDay } from './config.js';

// Existing installations used these mappings before per-class mstClassId was available.
const legacyClassIds: Record<string, number> = {
  'M1-2669': 1313,
  'M1-2646': 1295,
  'M1-2670': 1316,
  'M1-2651': 1296,
  'M1-2645': 1294,
  'M1-2663': 1321,
  'M1-2658': 1308,
  'M1-2657': 1307,
  'M1-2654': 1299,
  'M1-2661': 1311,
  'M1-2666': 1312,
  'M1-2672': 1324,
  'M1-2673': 1323,
  'M1-2653': 1291,
  'M1-2652': 1290,
  'M1-2647': 1300,
  'M1-2656': 1289,
};
interface MstStudent {
  uid: string;
  name: string;
  minutes: number | null;
  recordings: number | null;
  validRate: number | null;
}
const base = 'https://mstadmin.yixionline.com';
const text = (html: string) =>
  html
    .replace(/<[^>]*>/gu, ' ')
    .replace(/&nbsp;|&#160;/gu, ' ')
    .replace(/&amp;/gu, '&')
    .replace(/\s+/gu, ' ')
    .trim();
function numeric(value: string): number | null {
  const match = value.match(/-?\d+(?:\.\d+)?/u);
  return match ? Number(match[0]) : null;
}
function date(value: string): void {
  if (
    !/^\d{4}-\d{2}-\d{2}$/u.test(value) ||
    shanghaiDay(new Date(value + 'T00:00:00+08:00')) !== value
  )
    throw Error('APP数据日期不正确');
}
export function shanghaiStamp(now = Date.now()): string {
  return new Date(now + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
}

export class MstTeachingClient implements TeachingSource {
  public readonly dataSource = 'mst';
  private cookie = '';
  private blockedUntil = 0;
  private loginPending?: Promise<void>;
  private readonly shutdown = new AbortController();
  private readonly fallback: TeachingSiteClient;
  private readonly snapshots = new Map<string, { at: number; students: MstStudent[] }>();
  private readonly classId: number;
  private examsCache?: { at: number; value: unknown[] };
  private scheduleUnavailable = false;

  public constructor(private readonly config: TeachingSiteConfig) {
    const map = { ...legacyClassIds };
    for (const pair of (process.env.MST_CLASS_MAP ?? '').split(',').filter(Boolean)) {
      const [code, id] = pair.split(':');
      if (!code?.trim() || !Number.isSafeInteger(Number(id)) || Number(id) <= 0)
        throw Error('迈斯通班级编号配置无效');
      map[code.trim()] = Number(id);
    }
    this.classId = config.mstClassId ?? map[config.classCode] ?? 0;
    this.fallback = new TeachingSiteClient(config);
  }
  public close(): void {
    this.shutdown.abort();
    this.fallback.close();
  }

  private request(url: string, options: RequestInit = {}): Promise<Response> {
    return fetch(url, {
      ...options,
      headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...options.headers },
      redirect: 'manual',
      signal: AbortSignal.any([AbortSignal.timeout(30000), this.shutdown.signal]),
    });
  }
  private async login(): Promise<void> {
    if (this.cookie) return;
    if (this.loginPending) return this.loginPending;
    if (Date.now() < this.blockedUntil) throw Error('迈斯通登录暂时暂停，避免反复尝试');
    this.loginPending = (async () => {
      const username = process.env.MST_USER,
        password = process.env.MST_PASS;
      if (!username || !password) throw Error('迈斯通登录配置缺少 MST_USER 或 MST_PASS');
      const response = await this.request(base + '/login', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username, password }).toString(),
      });
      if (![200, 302].includes(response.status)) throw Error('迈斯通登录请求失败');
      const cookie = response.headers
        .getSetCookie()
        .map((value) => value.match(/JSESSIONID=[^;]+/u)?.[0])
        .find(Boolean);
      if (!cookie) throw Error('迈斯通登录未取得会话');
      this.cookie = cookie;
    })();
    try {
      await this.loginPending;
    } catch (error) {
      this.blockedUntil = Date.now() + 5 * 60000;
      throw error;
    } finally {
      this.loginPending = undefined;
    }
  }
  private async getHtml(url: string, retry = true): Promise<string> {
    await this.login();
    const response = await this.request(url);
    if (response.status === 302 && retry) {
      this.cookie = '';
      return this.getHtml(url, false);
    }
    if (response.status !== 200) throw Error('迈斯通页面读取失败');
    const html = await response.text();
    if (/name=["']password["']/iu.test(html) && !/学员ID|班级名称/u.test(html)) {
      this.cookie = '';
      throw Error('迈斯通会话已失效');
    }
    return html;
  }
  public async listClasses(): Promise<Array<{ id: number; name: string; classCode: string }>> {
    const found = new Map<number, { id: number; name: string; classCode: string }>();
    // Follow the existing admin list's numbered pagination, never probe guessed APIs.
    let pages = 1;
    for (let page = 1; page <= pages; page++) {
      const html = await this.getHtml(`${base}/dc/v2/class/index?page=${page}`);
      for (const row of html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/giu) ?? []) {
        const id = Number(row.match(/class\/detail\/(\d+)/u)?.[1]);
        const cells = (row.match(/<td\b[^>]*>[\s\S]*?<\/td>/giu) ?? []).map(text);
        const name = cells.find((c) => /M[1-5]-\d{4}(?!\d)/iu.test(c));
        const classCode = name?.match(/M[1-5]-\d{4}(?!\d)/iu)?.[0].toUpperCase();
        if (Number.isSafeInteger(id) && id > 0 && name && classCode)
          found.set(id, { id, name, classCode });
      }
      // The live site appends page twice (e.g. ?page=1&amp;page=6).
      // Its pager uses the final value; matching only the first silently reads page one forever.
      const numbered = [...html.matchAll(/href=["']([^"']*class\/index\?[^"']*)["']/gu)]
        .map((m) =>
          Number(new URL(m[1]!.replace(/&amp;/gu, '&'), base).searchParams.getAll('page').at(-1)),
        )
        .filter(Number.isSafeInteger);
      pages = Math.min(50, Math.max(pages, ...numbered));
    }
    if (!found.size) throw Error('迈斯通班级列表未返回可核验的记录');
    return [...found.values()];
  }
  public async classDetail(day: string) {
    date(day);
    if (!this.classId) throw Error(`${this.config.classCode} 尚未配置迈斯通班级号`);
    const html = await this.getHtml(
      `${base}/dc/v2/class/detail/${this.classId}?selectedDate=${day}&dateType=1`,
    );
    const picked = (label: string) =>
      text(
        html.match(
          new RegExp('<span>' + label + ':?<\\/span>\\s*<span>([\\s\\S]*?)<\\/span>', 'u'),
        )?.[1] ?? '',
      );
    const name = picked('班级名称');
    if (!name.includes(this.config.classCode)) throw Error('迈斯通班级与当前配置不匹配');
    return {
      id: this.classId,
      name,
      total: numeric(picked('总学生数')),
      active: numeric(picked('在读人数')),
      delayed: numeric(picked('延期人数')),
      refunded: numeric(picked('退费人数')),
    };
  }
  public async students(day: string): Promise<MstStudent[]> {
    date(day);
    if (!this.classId) throw Error(`${this.config.classCode} 尚未配置迈斯通班级号`);
    const html = await this.getHtml(
      `${base}/dc/v2/student/list?classId=${this.classId}&dateType=1&selectedDate=${day}&pageSize=1000&page=1`,
    );
    const rows: MstStudent[] = [];
    for (const row of html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/giu) ?? []) {
      const cells = (row.match(/<t[dh]\b[^>]*>[\s\S]*?<\/t[dh]>/giu) ?? []).map(text);
      const identity = cells[0]?.match(/学员ID:\s*(\d+)\s*名字:\s*(.+)/u);
      if (!identity || cells.length < 6) continue;
      rows.push({
        uid: identity[1]!,
        name: identity[2]!.trim(),
        minutes: numeric(cells[3]!),
        recordings: numeric(cells[4]!),
        validRate: numeric(cells[5]!),
      });
    }
    if (!rows.length || new Set(rows.map((row) => row.uid)).size !== rows.length)
      throw Error('迈斯通未返回完整可核验的学生数据');
    return rows;
  }
  private visible(rows: MstStudent[]): MstStudent[] {
    const binding = this.config.approvedPracticeBinding;
    return binding
      ? rows.filter((row) => row.name !== binding.name || row.uid !== binding.unmatchedUid)
      : rows;
  }
  public async detail(): Promise<Record<string, unknown>> {
    const day = shanghaiDay(new Date());
    const [info, students, exams] = await Promise.all([
      this.classDetail(day),
      this.students(day),
      this.exams(),
    ]);
    return {
      class: info,
      students: this.visible(students).map((row) => ({
        id: row.uid,
        name: row.name,
        status: 'active',
        qq: '',
      })),
      exams,
      scheduleUnavailable: this.scheduleUnavailable,
    };
  }
  private async exams(): Promise<unknown[]> {
    if (!this.config.classId) return [];
    if (this.examsCache && Date.now() - this.examsCache.at < 300000) return this.examsCache.value;
    try {
      const detail = await this.fallback.detail();
      if (!Array.isArray(detail.exams)) throw Error('排期格式无效');
      this.scheduleUnavailable = false;
      this.examsCache = { at: Date.now(), value: detail.exams as unknown[] };
      return this.examsCache.value;
    } catch {
      this.scheduleUnavailable = true;
      return [];
    }
  }
  public slots(examId: number): Promise<unknown[]> {
    return this.fallback.slots(examId);
  }
  public groups(examId: number): Promise<unknown> {
    return this.fallback.groups(examId);
  }
  public async pull(day: string): Promise<void> {
    date(day);
    this.snapshots.delete(day);
  }
  public async syncState(day = shanghaiDay(new Date()), final = false): Promise<unknown> {
    const students = this.visible(await this.students(day));
    const at = Date.now();
    this.snapshots.set(day, { at, students });
    return {
      rows: [{ day, snap: final ? 'final' : 'live', at: shanghaiStamp(at), status: 'ok' }],
      source: 'mst',
      timestampKind: 'fetched',
    };
  }
  public async practice(
    day: string,
    final: boolean,
    custom = DEFAULT_THRESHOLDS,
  ): Promise<unknown> {
    const thresholds: PracticeThresholds = parseThresholds(custom);
    let snapshot = this.snapshots.get(day);
    if (!snapshot || Date.now() - snapshot.at > 120000) {
      await this.syncState(day, final);
      snapshot = this.snapshots.get(day)!;
    }
    const students = snapshot.students.map((row) => {
      const missing = row.minutes === null || row.recordings === null || row.validRate === null;
      const passed =
        !missing &&
        row.minutes! >= thresholds.minutes &&
        row.recordings! >= thresholds.recordings &&
        row.validRate! >= thresholds.validRate;
      return {
        uid: row.uid,
        name: row.name,
        st: missing ? 'nodata' : passed ? 'pass' : 'fail',
        practice_min: row.minutes,
        record_cnt: row.recordings,
        valid_rate: row.validRate,
      };
    });
    return {
      ok: true,
      day,
      snap: final ? 'final' : 'live',
      students,
      rule: {
        min_practice: thresholds.minutes,
        min_record: thresholds.recordings,
        min_valid: thresholds.validRate,
        from_day: '2000-01-01',
      },
    };
  }
}

export function createTeachingSource(config: TeachingSiteConfig): TeachingSource {
  const mode = config.dataSource ?? process.env.TEACHING_DATA_SOURCE ?? 'site';
  if (!['site', 'mst'].includes(mode)) throw Error('教学数据源必须为 site 或 mst');
  return mode === 'mst' ? new MstTeachingClient(config) : new TeachingSiteClient(config);
}
