import { SafeError, normalizeActivity, type Activity, type Session } from './model.ts';

export type Fetcher = (input: string | URL, init?: RequestInit) => Promise<Response>;
const SCHOOL = 'https://nxg.zwu.edu.cn/api';
const MAX_RESPONSE = 8 * 1024 * 1024;

async function jsonResponse(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) throw new SafeError('INVALID_RESPONSE', '接口返回了空响应。');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE) {
        await reader.cancel();
        throw new SafeError('INVALID_RESPONSE', '接口响应过大，需要检查返回内容。');
      }
      chunks.push(value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof SafeError) throw error;
    throw new SafeError('INVALID_RESPONSE', '接口未返回预期 JSON，可能跳转到登录页或 VPN 页面。');
  } finally {
    reader.releaseLock();
  }
}

export class SchoolClient {
  fetcher: Fetcher;
  constructor(fetcher: Fetcher = fetch) { this.fetcher = fetcher; }

  private async post(path: string, session: Session, params: Record<string, string>): Promise<unknown> {
    const body = new URLSearchParams();
    for (const key of Object.keys(params).sort()) body.set(key, params[key]);
    try {
      const response = await this.fetcher(SCHOOL + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${session.token}` },
        body: body.toString(),
      });
      if (response.status === 401 || response.status === 403) throw new SafeError('AUTH_REQUIRED', '登录失效，请重新导入本人微信网页会话。');
      if (!response.ok) throw new SafeError('UPSTREAM_ERROR', '学校接口暂时不可用，已有数据已保留。');
      const result = await jsonResponse(response);
      if ([-2, 401, 403, '-2', '401', '403'].includes(result.code as number | string)) {
        throw new SafeError('AUTH_REQUIRED', '登录失效，请重新导入本人微信网页会话。');
      }
      if (result.code !== 0 && result.code !== '0') throw new SafeError('UPSTREAM_ERROR', '学校接口未返回成功状态，需要检查会话或接口变化。');
      return result.data;
    } catch (error) {
      if (error instanceof SafeError) throw error;
      throw new SafeError('NETWORK_ERROR', '无法连接学校接口，请检查校园网或学校 VPN。');
    }
  }

  async activities(session: Session, now = new Date(), includeEnded = true): Promise<Activity[]> {
    const rows = new Map<string, Record<string, unknown>>();
    // 跟原站一样查询本人 ID；不枚举其他学生、活动 ID 或账户。
    for (const state of includeEnded ? ['0', '1', '2'] : ['0', '1']) {
      const data = await this.post('/s/credit/getHdBmList', session, { moduleId: '', schoolTerm: '', state, studentId: session.studentId });
      if (data !== null && !Array.isArray(data)) throw new SafeError('INVALID_RESPONSE', '活动列表结构变化，需要检查接口适配。');
      for (const item of data ?? []) {
        const normalized = normalizeActivity(item, now);
        rows.set(normalized.id, item as Record<string, unknown>);
      }
    }
    // 验证阶段抽取前 3 条详情，避免对全校历史活动逐条请求。
    for (const [id, row] of [...rows].slice(0, 3)) {
      const detail = await this.post('/c/credit/getHdBmDetails', session, { id, studentId: session.studentId });
      if (!detail || typeof detail !== 'object' || Array.isArray(detail) || String((detail as Record<string, unknown>).id) !== id) {
        throw new SafeError('INVALID_RESPONSE', '活动详情缺失或 ID 不一致，需要检查接口适配。');
      }
      rows.set(id, { ...row, ...detail });
    }
    return [...rows.values()].map(row => normalizeActivity(row, now));
  }
}

export class BarkClient {
  fetcher: Fetcher;
  constructor(fetcher: Fetcher = fetch) { this.fetcher = fetcher; }

  async send(deviceKey: string, title: string, body: string): Promise<void> {
    try {
      const response = await this.fetcher('https://api.day.app/push', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_key: deviceKey, title, body, group: '智慧思政活动提醒' }),
      });
      if (!response.ok) throw new Error();
      const result = await jsonResponse(response);
      if (result.code !== 200) throw new Error();
    } catch {
      throw new SafeError('BARK_FAILED', 'Bark 未确认发送成功，请检查网络和设备 Key；这不代表手机已经收到。');
    }
  }
}
