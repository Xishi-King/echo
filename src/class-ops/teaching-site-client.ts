import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { object, array, scalarText, type ApprovedPracticeBinding } from './teaching-policy.js';
import type { PracticeThresholds } from './thresholds.js';
const exec = promisify(execFile);
export interface TeachingSiteConfig {
  dataSource?: 'site' | 'mst';
  mstClassId?: number;
  enabled: boolean;
  baseUrl: string;
  classId: number;
  classCode: string;
  groupId: string;
  ownerQq: string;
  pythonPath: string;
  credentialScript: string;
  artifactNode: string;
  renderer: string;
  reportDirectory: string;
  databasePath: string;
  reflectionRemindersEnabled?: boolean;
  ownerName?: string;
  recipientName?: string;
  staffNames?: string[];
  useWebsiteRule?: boolean;
  approvedPracticeBinding?: ApprovedPracticeBinding;
}
export interface TeachingSource {
  readonly dataSource?: 'site' | 'mst';
  close?(): void;
  detail(): Promise<Record<string, unknown>>;
  slots(examId: number): Promise<unknown[]>;
  groups(examId: number): Promise<unknown>;
  practice(day: string, final: boolean, thresholds?: PracticeThresholds): Promise<unknown>;
  syncState(day?: string, final?: boolean): Promise<unknown>;
  pull(day: string): Promise<void>;
}
export class TeachingSiteClient implements TeachingSource {
  private readonly shutdown = new AbortController();
  public close(): void {
    this.shutdown.abort();
  }
  private token = '';
  private expires = 0;
  private blockedUntil = 0;
  public constructor(
    private readonly config: TeachingSiteConfig,
    private readonly credentials = async () => {
      try {
        const result = await exec(config.pythonPath, [config.credentialScript, 'read'], {
          windowsHide: true,
          timeout: 10000,
          maxBuffer: 16384,
        });
        return JSON.parse(result.stdout) as { email: string; password: string };
      } catch {
        throw Error('无法读取当前Windows用户的网站登录凭据');
      }
    },
  ) {}
  private async post(
    path: string,
    body: unknown,
    authenticated = true,
  ): Promise<Record<string, unknown>> {
    if (authenticated) await this.login();
    const response = await fetch(new URL(path, this.config.baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authenticated ? { Authorization: 'Bearer ' + this.token } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(30000), this.shutdown.signal]),
      redirect: 'error',
    });
    if (response.status === 401) {
      this.token = '';
      throw Error('网站会话已失效，下次检查重新登录');
    }
    if (!response.ok) throw Error('教学网站HTTP ' + response.status);
    const result = object(await response.json());
    if (result.ok === false || result.error) throw Error('教学网站拒绝本次请求');
    return result;
  }
  private async login(): Promise<void> {
    if (this.token && Date.now() < this.expires) return;
    if (Date.now() < this.blockedUntil) throw Error('网站登录暂时暂停，避免反复尝试');
    try {
      const credentials = await this.credentials();
      const result = await this.post('/api/auth/login', credentials, false);
      if (typeof result.token !== 'string' || !result.token) throw Error('网站登录未返回令牌');
      this.token = result.token;
      this.expires = Date.now() + 45 * 60000;
    } catch {
      this.blockedUntil = Date.now() + 15 * 60000;
      throw Error('教学网站登录未成功，已暂停15分钟重试');
    }
  }
  private async rpc(name: string, args: unknown): Promise<unknown> {
    const result = await this.post('/api/rpc/' + name, args);
    const data = result.data;
    if (data && typeof data === 'object' && !Array.isArray(data) && object(data).ok === false)
      throw Error('教学网站业务数据不可用');
    return data;
  }
  public async detail(): Promise<Record<string, unknown>> {
    const data = object(await this.rpc('xa_class_detail', { p_class_id: this.config.classId }));
    const info = object(data.class);
    if (
      Number(info.id) !== this.config.classId ||
      !scalarText(info.name).includes(this.config.classCode)
    )
      throw Error('教学网站班级与授权群不匹配');
    return data;
  }
  public async slots(examId: number): Promise<unknown[]> {
    return array(await this.rpc('xa_slots', { p_exam_id: examId }));
  }
  public async groups(examId: number): Promise<unknown> {
    return this.rpc('xa_booking_week', {
      p_class_id: this.config.classId,
      p_exam_id: examId,
      p_cat: 'show',
    });
  }
  public async practice(day: string, final: boolean): Promise<unknown> {
    return this.rpc('xa_app_day', {
      p_class_id: this.config.classId,
      p_day: day,
      p_snap: final ? 'final' : 'live',
    });
  }
  public async syncState(): Promise<unknown> {
    return this.rpc('xa_app_sync_state', { p_class_id: this.config.classId });
  }
  public async pull(day: string): Promise<void> {
    await this.post('/api/mst/pull', { class_id: this.config.classId, day, snap: 'live' });
  }
}
