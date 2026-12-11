export interface Session {
  token: string;
  studentId: string;
}

export interface Secrets {
  session?: Session;
  barkKey?: string;
}

export interface Vault {
  read(): Promise<Secrets>;
  update(change: (secrets: Secrets) => Secrets): Promise<void>;
}

export type FailureCode = 'AUTH_REQUIRED' | 'NETWORK_ERROR' | 'UPSTREAM_ERROR' | 'INVALID_RESPONSE' | 'INVALID_INPUT' | 'BARK_FAILED';

export class SafeError extends Error {
  code: FailureCode;
  constructor(code: FailureCode, message: string) {
    super(message);
    this.name = 'SafeError';
    this.code = code;
  }
}

export function safeMessage(error: unknown): string {
  return error instanceof SafeError ? error.message : '操作失败，请检查本机服务；凭据未写入错误信息。';
}

export function parseSession(value: unknown): Session {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SafeError('INVALID_INPUT', '请粘贴本人会话 JSON，不能使用带 code 的网址代替。');
  }
  const input = value as Record<string, unknown>;
  const token = typeof input.token === 'string' ? input.token.trim().replace(/^Bearer\s+/i, '') : '';
  const studentId = typeof input.studentId === 'number' && Number.isSafeInteger(input.studentId)
    ? String(input.studentId) : typeof input.studentId === 'string' ? input.studentId.trim() : '';
  if (token.length < 8 || token.length > 8192 || /[\r\n\x00]/.test(token) || !/^[\w:-]{1,80}$/.test(studentId)) {
    throw new SafeError('INVALID_INPUT', '会话需要有效的 token 和 studentId，请从本人已登录网页重新导出。');
  }
  return { token, studentId };
}

export interface Activity {
  id: string;
  title: string;
  category: string;
  signupStartsAt: string | null;
  signupEndsAt: string | null;
  startsAt: string | null;
  endsAt: string | null;
  location: string;
  sourceUrl: string;
  observedAt: string;
}

export interface Attempt {
  at: string;
  durationMs: number;
  outcome: 'success' | FailureCode;
  activityCount: number;
  missingSignupTimeCount: number;
}

// 原站没有时区的时间一律按 Asia/Shanghai 解释，不依赖电脑时区。
export function schoolTime(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const local = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (local) {
    const [year, month, day, hour, minute, second] = local.slice(1).map(v => Number(v ?? 0));
    const utc = Date.UTC(year, month - 1, day, hour, minute, second);
    const roundtrip = new Date(utc);
    if (year < 2000 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59
      || roundtrip.getUTCFullYear() !== year || roundtrip.getUTCMonth() !== month - 1
      || roundtrip.getUTCDate() !== day) return null;
    return new Date(utc - 8 * 60 * 60 * 1000).toISOString();
  }
  // 已含时区的 ISO 格式也严格验证日期，拒绝 JS 自动把 2 月 30 日滚到 3 月。
  const zoned = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(text);
  if (!zoned) return null;
  if (!schoolTime(`${zoned[1]}-${zoned[2]}-${zoned[3]} ${zoned[4]}:${zoned[5]}:${zoned[6]}`)) return null;
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

export function normalizeActivity(value: unknown, now: Date): Activity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SafeError('INVALID_RESPONSE', '活动记录格式变化，需要检查接口适配。');
  const row = value as Record<string, unknown>;
  if ((typeof row.id !== 'string' && typeof row.id !== 'number') || !String(row.id).trim()) {
    throw new SafeError('INVALID_RESPONSE', '活动缺少 ID，需要检查接口适配。');
  }
  const id = String(row.id);
  return {
    id,
    title: typeof row.projectName === 'string' ? row.projectName : '未命名活动',
    category: typeof row.module === 'string' ? row.module : '',
    signupStartsAt: schoolTime(row.bmStart), signupEndsAt: schoolTime(row.bmEnd),
    startsAt: schoolTime(row.startTime), endsAt: schoolTime(row.endTime),
    location: typeof row.address === 'string' ? row.address : '',
    sourceUrl: `https://nxg.zwu.edu.cn/zhxg/#/lifePractice/signup/detail?id=${encodeURIComponent(id)}`,
    observedAt: now.toISOString(),
  };
}
