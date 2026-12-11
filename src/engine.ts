import { SafeError, parseSession, type Attempt, type Vault, type Session, type Activity } from './model.ts';
import { Store, DAY_MS, type Observation } from './store.ts';
import { SchoolClient, BarkClient } from './upstream.ts';

interface SchoolReader { activities(session: Session, now?: Date, includeEnded?: boolean): Promise<Activity[]>; }
interface BarkSender { send(key: string, title: string, body: string): Promise<void>; }

export class VerificationEngine {
  store: Store;
  vault: Vault;
  school: SchoolReader;
  bark: BarkSender;
  now: () => Date;
  private running: Promise<Attempt | null> | null = null;

  constructor(store: Store, vault: Vault, options: { school?: SchoolReader; bark?: BarkSender; now?: () => Date } = {}) {
    this.store = store; this.vault = vault;
    this.school = options.school ?? new SchoolClient(); this.bark = options.bark ?? new BarkClient();
    this.now = options.now ?? (() => new Date());
  }
  async importSession(value: unknown): Promise<Attempt | null> {
    await this.running;
    const session = parseSession(value);
    await this.vault.update(secrets => ({ ...secrets, session }));
    this.store.set('authState', 'pending');
    this.store.set('authNoticeSent', false);
    return this.check();
  }
  async clearSession(): Promise<void> {
    await this.running;
    await this.vault.update(({ session: _session, ...rest }) => rest);
    this.store.set('authState', 'missing');
    this.store.stopObservation(this.now());
  }
  async saveBarkKey(value: unknown): Promise<void> {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{8,256}$/.test(value.trim())) throw new SafeError('INVALID_INPUT', '请输入 Bark 设备 Key，不要粘贴完整推送网址。');
    await this.vault.update(secrets => ({ ...secrets, barkKey: (value as string).trim() }));
  }
  async testBark(): Promise<void> {
    const { barkKey } = await this.vault.read();
    if (!barkKey) throw new SafeError('INVALID_INPUT', '请先保存本人的 Bark 设备 Key。');
    try {
      await this.bark.send(barkKey, '智慧思政连接测试', '电脑服务已发出测试通知。请确认 iPhone 实际收到；如需验证校外通知，请先切换手机到移动网络。');
      this.store.set('barkTest', { at: this.now().toISOString(), state: 'provider_accepted' });
    } catch (error) {
      this.store.set('barkTest', { at: this.now().toISOString(), state: 'failed' });
      throw error;
    }
  }
  check(): Promise<Attempt | null> {
    if (this.running) return this.running;
    this.running = this.performCheck().finally(() => { this.running = null; });
    return this.running;
  }
  async drain(): Promise<void> { await this.running; }
  private async performCheck(): Promise<Attempt | null> {
    const { session } = await this.vault.read();
    if (!session) return null;
    const started = this.now();
    let attempt: Attempt;
    try {
      const lastEnded = this.store.get<string>('lastEndedSyncAt');
      const includeEnded = !lastEnded || started.getTime() - Date.parse(lastEnded) >= DAY_MS;
      const activities = await this.school.activities(session, started, includeEnded);
      attempt = { at: started.toISOString(), durationMs: Math.max(0, this.now().getTime() - started.getTime()), outcome: 'success',
        activityCount: activities.length, missingSignupTimeCount: activities.filter(row => !row.signupStartsAt).length };
      this.store.record(attempt, activities);
      this.store.set('authState', 'valid');
      this.store.set('authNoticeSent', false);
      if (includeEnded) this.store.set('lastEndedSyncAt', started.toISOString());
    } catch (error) {
      attempt = { at: started.toISOString(), durationMs: Math.max(0, this.now().getTime() - started.getTime()),
        outcome: error instanceof SafeError ? error.code : 'UPSTREAM_ERROR', activityCount: 0, missingSignupTimeCount: 0 };
      this.store.record(attempt);
      if (attempt.outcome === 'AUTH_REQUIRED') {
        this.store.set('authState', 'expired');
        await this.notifyExpiredSession();
      }
    }
    return attempt;
  }
  private async notifyExpiredSession(): Promise<void> {
    if (this.store.get<boolean>('authNoticeSent')) return;
    const { barkKey } = await this.vault.read();
    if (!barkKey) return;
    try {
      await this.bark.send(barkKey, '智慧思政登录已失效', '请在校园网电脑重新导入本人微信网页会话。已有验证数据已保留。');
      this.store.set('authNoticeSent', true);
      this.store.set('authNotice', { at: this.now().toISOString(), state: 'provider_accepted' });
    } catch {
      this.store.set('authNotice', { at: this.now().toISOString(), state: 'failed' });
    }
  }
  async startObservation(): Promise<void> {
    if (this.store.get<Observation>('observation') && this.store.observationStatus(this.now())?.state === 'running') {
      throw new SafeError('INVALID_INPUT', '24 小时观察正在进行，无需重复开始。');
    }
    const result = await this.check();
    if (!result || result.outcome !== 'success') throw new SafeError('INVALID_INPUT', '请先成功查询真实活动，再开始 24 小时观察。');
    this.store.startObservation(this.now());
    await this.check();
  }
  async status() {
    const secrets = await this.vault.read();
    const activities = this.store.activities();
    const observation = this.store.observationStatus(this.now());
    const authState = this.store.get<string>('authState') ?? 'missing';
    return {
      phase: 'verification', fullAppImplemented: false,
      sessionConfigured: Boolean(secrets.session), barkConfigured: Boolean(secrets.barkKey), authState,
      activityCount: activities.length, activitiesWithSignupTime: activities.filter(row => row.signupStartsAt).length,
      lastAttempt: this.store.get<Attempt>('lastAttempt'), lastSuccessAt: this.store.get<string>('lastSuccessAt'),
      observation, checking: Boolean(this.running), recentAttempts: this.store.recentAttempts(),
      barkTest: this.store.get<{ at: string; state: string }>('barkTest'), authNotice: this.store.get('authNotice'),
      gate: {
        sessionReusable: authState === 'valid',
        signupFieldsObserved: activities.some(row => row.signupStartsAt !== null),
        continuous24HoursObserved: Boolean(observation?.continuityPassed && observation.durationMs >= DAY_MS),
        sourceComparison: 'requires_manual_confirmation',
        iPhoneLanReachability: 'requires_phone_probe',
        barkReceiptOnCellular: 'requires_manual_confirmation',
        reauthorization: 'requires_expired_session_and_reimport_test',
        passed: false,
      },
    };
  }
  async report() {
    const status = await this.status();
    return { generatedAt: this.now().toISOString(), reportVersion: 1, project: '智慧思政活动提醒',
      ...status,
      limitations: [
        '本报告只包含计数、状态和时间，不含 token、学生 ID、Bark Key 或活动明细。',
        'Bark 接口成功仅代表服务接受请求，不等于手机实际收到。',
        '登录过期后需本人重新导入会话，不承诺无感续期。',
        '完整提醒服务与 iOS App 尚未开发；真实会话、持续观察及手机验证通过后进入下一阶段。',
      ] };
  }
}
