import test from 'node:test';
import assert from 'node:assert/strict';
import { get as httpGet } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { normalizeActivity, parseSession, schoolTime, SafeError, type Activity, type Secrets, type Vault } from '../src/model.ts';
import { SchoolClient, BarkClient, type Fetcher } from '../src/upstream.ts';
import { Store, POLL_MS, DAY_MS } from '../src/store.ts';
import { VerificationEngine } from '../src/engine.ts';
import { WindowsVault } from '../src/vault.ts';
import { createAdminServer } from '../src/http.ts';

const session = { token: 'fixture-token-not-a-real-credential', studentId: 'fixture-student' };
const rawActivity = { id: 'event-one', projectName: '测试活动', module: '志愿服务', bmStart: '2026-12-13 14:00:00', bmEnd: '2026-12-14 12:00:00' };
const now = new Date('2026-12-11T00:00:00Z');
const activity = normalizeActivity(rawActivity, now);
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
class MemoryVault implements Vault {
  value: Secrets = {};
  async read() { return structuredClone(this.value); }
  async update(change: (value: Secrets) => Secrets) { this.value = change(structuredClone(this.value)); }
}
async function temporaryDirectory(): Promise<string> {
  const root = resolve('runtime/test-tmp');
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, 'case-'));
}
async function removeTemporaryDirectory(directory: string): Promise<void> {
  const root = await realpath(resolve('runtime/test-tmp'));
  const target = await realpath(directory);
  if (!target.toLowerCase().startsWith((root + sep).toLowerCase())) throw new Error('Refusing cleanup outside the test workspace');
  await rm(target, { recursive: true, force: true });
}
function successfulSchool() { return { activities: async () => [activity] }; }

test('学校无时区时间固定按北京时间解释，支持斜杠和跨年', () => {
  assert.equal(schoolTime('2026-12-13 14:00:00'), '2026-12-13T06:00:00.000Z');
  assert.equal(schoolTime('2027/01/01 00:00:00'), '2026-12-31T16:00:00.000Z');
  assert.equal(schoolTime('2026-12-13T14:00:00+08:00'), '2026-12-13T06:00:00.000Z');
});
test('不猜测缺失、无效或只有日期的报名时间', () => {
  for (const value of [null, '', '2026-02-30 08:00:00', '2026-02-30T08:00:00Z', '2026-13-01 08:00:00', '2026-12-13', '2026-12-13 24:00:00']) assert.equal(schoolTime(value), null);
});
test('会话导入拒绝授权网址和请求头注入，不在错误中回显秘密', () => {
  assert.deepEqual(parseSession(session), session);
  assert.throws(() => parseSession('https://school/?code=expired'), SafeError);
  assert.throws(() => parseSession({ token: 'secret\r\nInjected: header', studentId: 'me' }), error => error instanceof SafeError && !error.message.includes('secret'));
});
test('适配器只向原学校域名发送本人鉴权和 studentId，合并状态重复项并抽样详情', async () => {
  const states: string[] = [];
  const fetcher: Fetcher = async (url, init) => {
    assert.equal(new URL(url).origin, 'https://nxg.zwu.edu.cn');
    assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${session.token}`);
    assert.equal(init?.redirect, 'error');
    const params = new URLSearchParams(String(init?.body));
    assert.equal(params.get('studentId'), session.studentId);
    if (String(url).endsWith('getHdBmList')) { states.push(params.get('state')!); return json({ code: 0, data: [rawActivity] }); }
    assert.equal(params.get('id'), rawActivity.id);
    return json({ code: 0, data: { ...rawActivity, address: '钱湖校区' } });
  };
  const activities = await new SchoolClient(fetcher).activities(session, now);
  assert.deepEqual(states, ['0', '1', '2']);
  assert.equal(activities.length, 1); assert.equal(activities[0].location, '钱湖校区');
});
test('首次之后可以省略已结束活动；原站 null 列表视为空，不伪造活动', async () => {
  const states: string[] = [];
  const client = new SchoolClient(async (_url, init) => { states.push(new URLSearchParams(String(init?.body)).get('state')!); return json({ code: 0, data: null }); });
  assert.deepEqual(await client.activities(session, now, false), []);
  assert.deepEqual(states, ['0', '1']);
});
test('同时识别 HTTP 和业务层登录失效', async () => {
  for (const response of [json({}, 401), json({}, 403), json({ code: 401 }), json({ code: '-2' })]) {
    await assert.rejects(new SchoolClient(async () => response).activities(session), error => error instanceof SafeError && error.code === 'AUTH_REQUIRED');
  }
});
test('HTML、接口结构变化、错误码、超时不能变成空列表成功', async () => {
  const fetchers: Fetcher[] = [async () => new Response('<html>VPN login</html>'), async () => json({ code: 0, data: {} }), async () => json({ code: 500, msg: session.token }), async () => { throw new Error(session.token); }];
  for (const fetcher of fetchers) await assert.rejects(new SchoolClient(fetcher).activities(session), error => error instanceof SafeError && !error.message.includes(session.token));
});
test('详情 ID 不一致时拒绝整次结果', async () => {
  const client = new SchoolClient(async url => json({ code: 0, data: String(url).endsWith('getHdBmList') ? [rawActivity] : { ...rawActivity, id: 'different' } }));
  await assert.rejects(client.activities(session), error => error instanceof SafeError && error.code === 'INVALID_RESPONSE');
});
test('Bark 使用 JSON POST，不把 Key 放入 URL；成功只表示服务已接受', async () => {
  const bark = new BarkClient(async (url, init) => {
    assert.equal(url, 'https://api.day.app/push');
    assert.equal(JSON.parse(String(init?.body)).device_key, 'fixture-bark-key');
    return json({ code: 200 });
  });
  await bark.send('fixture-bark-key', '测试', '正文');
});
test('Bark 业务失败会报错，且屏蔽上游的凭据内容', async () => {
  const bark = new BarkClient(async () => json({ code: 400, message: session.token }));
  await assert.rejects(bark.send('fixture-bark-key', '测试', '正文'), error => error instanceof SafeError && error.code === 'BARK_FAILED' && !error.message.includes(session.token));
});
test('查询失败保留缓存；过期提示在同一次失效期间去重，重新导入恢复', async () => {
  const store = new Store(':memory:'); const vault = new MemoryVault();
  let fail = false; let notifications = 0;
  const engine = new VerificationEngine(store, vault, { now: () => now, school: { activities: async () => { if (fail) throw new SafeError('AUTH_REQUIRED', 'expired'); return [activity]; } }, bark: { send: async () => { notifications++; } } });
  try {
    await engine.saveBarkKey('fixture-bark-key'); await engine.importSession(session);
    fail = true; await engine.check(); await engine.check();
    assert.equal(store.activities().length, 1); assert.equal(notifications, 1);
    assert.equal((await engine.status()).authState, 'expired');
    fail = false; await engine.importSession(session); assert.equal((await engine.status()).authState, 'valid');
    const report = JSON.stringify(await engine.report());
    for (const secret of [session.token, session.studentId, 'fixture-bark-key']) assert.equal(report.includes(secret), false);
    assert.equal(report.includes(activity.title), false);
    assert.equal((await engine.report()).gate.passed, false);
  } finally { store.close(); }
});
test('同时发起的检查合并成一次，不累积轮询请求', async () => {
  const store = new Store(':memory:'); const vault = new MemoryVault(); vault.value.session = session;
  let release!: () => void; let calls = 0;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const engine = new VerificationEngine(store, vault, { school: { activities: async () => { calls++; await wait; return [activity]; } } });
  try { const first = engine.check(); const second = engine.check(); release(); await Promise.all([first, second]); assert.equal(calls, 1); }
  finally { store.close(); }
});
test('SQLite 重开恢复活动和观察记录，停机 24 小时不能冒充连续验证', async () => {
  const directory = await temporaryDirectory(); const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  try {
    store.startObservation(now); store.record({ at: now.toISOString(), outcome: 'success', durationMs: 1, activityCount: 1, missingSignupTimeCount: 0 }, [activity]);
    store.close(); store = new Store(path);
    assert.equal(store.activities()[0].id, activity.id);
    const result = store.observationStatus(new Date(now.getTime() + DAY_MS));
    assert.equal(result?.complete, true); assert.equal(result?.continuityPassed, false);
  } finally { store.close(); await removeTemporaryDirectory(directory); }
});
test('实际覆盖 24 小时且无缺口时通过连续性，有失败时仍如实标记未通过', () => {
  const store = new Store(':memory:');
  try {
    store.startObservation(now);
    for (let elapsed = 0; elapsed <= DAY_MS; elapsed += POLL_MS) store.record({ at: new Date(now.getTime() + elapsed).toISOString(), outcome: 'success', durationMs: 1, activityCount: 1, missingSignupTimeCount: 0 });
    assert.equal(store.observationStatus(new Date(now.getTime() + DAY_MS))?.continuityPassed, true);
    store.record({ at: new Date(now.getTime() + DAY_MS).toISOString(), outcome: 'NETWORK_ERROR', durationMs: 1, activityCount: 0, missingSignupTimeCount: 0 });
    assert.equal(store.observationStatus(new Date(now.getTime() + DAY_MS))?.continuityPassed, false);
  } finally { store.close(); }
});
test('无会话时不能开始观察；删除会话停止观察且不删除历史活动', async () => {
  const store = new Store(':memory:'); const vault = new MemoryVault();
  const engine = new VerificationEngine(store, vault, { school: successfulSchool(), now: () => now });
  try {
    await assert.rejects(engine.startObservation(), SafeError);
    await engine.importSession(session); await engine.startObservation(); await engine.clearSession();
    assert.equal(store.observationStatus(now)?.state, 'stopped');
    assert.equal(store.activities().length, 1); assert.equal((await vault.read()).session, undefined);
  } finally { store.close(); }
});
test('本机 API 拒绝无口令、跨站和错误 Host；报告与静态页可正常读取', async () => {
  const directory = await temporaryDirectory(); const store = new Store(':memory:');
  const engine = new VerificationEngine(store, new MemoryVault(), { school: successfulSchool() });
  let wechatReads = 0;
  const admin = await createAdminServer(engine, directory, 0, async () => { wechatReads++; return session; });
  try {
    assert.equal((await fetch(admin.origin + '/api/status')).status, 401);
    const headers = { Authorization: `Bearer ${admin.accessToken}` };
    assert.equal((await fetch(admin.origin + '/api/status', { headers: { ...headers, Origin: 'https://other.example' } })).status, 403);
    const wrongHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpGet(admin.origin + '/api/status', { headers: { ...headers, Host: 'other.example' } }, response => {
        response.resume(); response.on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
    });
    assert.equal(wrongHostStatus, 403);
    const wechatDenied = await fetch(admin.origin + '/api/session/wechat', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(wechatDenied.status, 400); assert.equal(wechatReads, 0);
    const wechatImported = await fetch(admin.origin + '/api/session/wechat', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{"confirmOwnAccount":true}' });
    assert.equal(wechatImported.status, 200); assert.equal(wechatReads, 1);
    assert.equal((await wechatImported.text()).includes(session.token), false);
    const imported = await fetch(admin.origin + '/api/session', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ session, confirmOwnAccount: true }) });
    assert.equal(imported.status, 200);
    const state = await (await fetch(admin.origin + '/api/status', { headers })).text();
    assert.equal(state.includes(session.token), false); assert.equal(state.includes(session.studentId), false);
    const page = await fetch(admin.origin + '/'); assert.equal(page.status, 200); assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    assert.match(await page.text(), /导入本人会话/);
    assert.equal((await fetch(admin.origin + '/style.css')).status, 200);
    const exported = await fetch(admin.origin + '/api/report/export', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(exported.status, 200);
    assert.equal((await readFile(join(directory, 'reports/verification-latest.json'), 'utf8')).includes(session.token), false);
  } finally {
    await new Promise<void>((resolve, reject) => admin.server.close(error => error ? reject(error) : resolve()));
    store.close(); await removeTemporaryDirectory(directory);
  }
});
test('Windows DPAPI 凭据加密落盘，重开可恢复，连续更新不丢字段', { skip: process.platform !== 'win32' }, async () => {
  const directory = await temporaryDirectory(); const path = join(directory, 'secrets.dpapi');
  try {
    const vault = new WindowsVault(path);
    await Promise.all([vault.update(value => ({ ...value, session })), vault.update(value => ({ ...value, barkKey: 'fixture-bark-key' }))]);
    assert.equal((await readFile(path)).includes(Buffer.from(session.token)), false);
    const recovered = await new WindowsVault(path).read();
    assert.deepEqual(recovered, { session, barkKey: 'fixture-bark-key' });
  } finally { await removeTemporaryDirectory(directory); }
});
