const $ = id => document.getElementById(id);
const token = location.hash.slice(1);
history.replaceState(null, '', '/');
let busy = false;
const outcomes = { success: '成功', AUTH_REQUIRED: '登录已失效', NETWORK_ERROR: '网络连接失败', UPSTREAM_ERROR: '学校接口异常', INVALID_RESPONSE: '接口内容变化', INVALID_INPUT: '配置错误' };
const date = value => value ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false }).format(new Date(value)) : '尚无记录';
function feedback(message, error = false) { $('feedback').textContent = message; $('feedback').classList.toggle('error', error); }
async function api(path, method = 'GET', body) {
  const response = await fetch('/api/' + path, { method, cache: 'no-store', headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '本机服务请求失败');
  return result;
}
function line(parent, text) { const item = document.createElement('li'); item.textContent = text; parent.append(item); }
async function refresh() {
  const [status, activities] = await Promise.all([api('status'), api('activities')]);
  $('auth').textContent = ({ missing: '未导入', pending: '待验证', valid: '已通过查询', expired: '需要重新授权' })[status.authState] || '待检查';
  $('count').textContent = status.activityCount; $('last-sync').textContent = date(status.lastSuccessAt);
  $('bark-state').textContent = status.barkTest ? `最近通知测试：${date(status.barkTest.at)} · ${status.barkTest.state === 'provider_accepted' ? 'Bark 已接受，待确认手机收到' : '发送失败'}` : status.barkConfigured ? 'Key 已保存，可以发送测试通知。' : '尚未配置';
  const observation = status.observation;
  $('observation').textContent = observation ? `${({ running: '观察中', completed: '观察时间已结束', stopped: '已停止' })[observation.state]} · ${(observation.elapsedMs / 3600000).toFixed(1)} / 24 小时 · 成功 ${observation.successfulChecks} 次 / 失败 ${observation.failedChecks} 次${observation.complete ? observation.continuityPassed ? ' · 连续性检查通过' : ' · 连续性未通过' : ''}` : '尚未开始 24 小时观察';
  $('start-observation').disabled = busy || observation?.state === 'running'; $('stop-observation').disabled = busy || !observation || observation.state !== 'running';
  $('gate').replaceChildren();
  line($('gate'), status.gate.sessionReusable ? '已验证：本人会话可以查询活动' : '待验证：本人会话查询');
  line($('gate'), status.gate.signupFieldsObserved ? '已观察到：报名开始时间' : '待验证：带报名开始时间的活动');
  line($('gate'), status.gate.continuous24HoursObserved ? '已完成：24 小时连续性检查' : '待完成：24 小时连续观察');
  line($('gate'), '需本人核对：微信页面一致性、重新授权、iPhone 网络和移动网络接收通知');
  $('activities').replaceChildren();
  for (const activity of activities) {
    const row = document.createElement('tr');
    for (const value of [activity.title, activity.category || '—', activity.signupStartsAt ? date(activity.signupStartsAt) : '缺少报名时间', activity.signupEndsAt ? date(activity.signupEndsAt) : '未知']) { const cell = document.createElement('td'); cell.textContent = value; row.append(cell); }
    $('activities').append(row);
  }
  $('empty').hidden = activities.length > 0; $('attempts').replaceChildren();
  for (const attempt of status.recentAttempts) line($('attempts'), `${date(attempt.at)} · ${outcomes[attempt.outcome] || '检查失败'}${attempt.outcome === 'success' ? ` · 查询 ${attempt.activityCount} 个活动` : ''}`);
}
function action(id, handler, success) {
  $(id).addEventListener('click', async () => {
    if (busy) return; busy = true;
    document.querySelectorAll('button').forEach(button => { button.disabled = true; }); feedback('正在处理，请保持窗口打开…');
    try { await handler(); feedback(success); } catch (error) { feedback(error.message || '操作失败', true); }
    finally { busy = false; document.querySelectorAll('button').forEach(button => { button.disabled = false; }); try { await refresh(); } catch { feedback('本机服务暂时不可达，请检查启动窗口。', true); } }
  });
}
action('import-wechat', async () => {
  if (!$('own-account').checked) throw new Error('请先确认电脑微信中登录的是本人账号。');
  const result = await api('session/wechat', 'POST', { confirmOwnAccount: true });
  $('own-account').checked = false;
  if (result.attempt?.outcome !== 'success') throw new Error('已导入会话，但学校查询尚未通过：' + (outcomes[result.attempt?.outcome] || '请检查校园网或重新登录智慧思政'));
}, '已从电脑微信导入并通过活动查询，无需控制台。');
action('import-session', async () => {
  let session; try { session = JSON.parse($('session').value); } catch { throw new Error('会话 JSON 格式错误，请重新复制。'); }
  const confirmed = $('own-account').checked; $('session').value = ''; $('own-account').checked = false;
  const result = await api('session', 'POST', { session, confirmOwnAccount: confirmed });
  if (result.attempt?.outcome !== 'success') throw new Error('会话已加密保存，但查询尚未通过：' + (outcomes[result.attempt?.outcome] || '请检查校园网与本人会话'));
}, '会话查询成功。请对照微信页面核对活动，并开始 24 小时观察。');
action('clear-session', () => api('session', 'DELETE'), '已移除会话，已有活动与检查记录保留。');
action('check', async () => { const result = await api('check', 'POST', {}); if (!result.attempt) throw new Error('请先导入本人会话。'); if (result.attempt.outcome !== 'success') throw new Error(outcomes[result.attempt.outcome] || '检查失败'); }, '活动查询成功。');
action('save-bark', async () => { const deviceKey = $('bark-key').value; $('bark-key').value = ''; await api('bark', 'POST', { deviceKey }); }, 'Bark Key 已加密保存。');
action('test-bark', () => api('bark/test', 'POST', {}), 'Bark 已接受测试请求，请确认 iPhone 确实收到。');
action('start-observation', () => api('observation/start', 'POST', {}), '24 小时观察已开始。请保持电脑和启动窗口持续运行。');
action('stop-observation', () => api('observation/stop', 'POST', {}), '观察已停止，原有记录保留。');
action('export-report', async () => { const result = await api('report/export', 'POST', {}); $('report-path').textContent = '已写入：' + result.path; }, '已生成不含凭据和活动明细的报告。');
if (!token) feedback('缺少临时管理口令。请从启动窗口复制完整地址重新打开，刷新页面会丢失口令。', true);
else refresh().then(() => feedback('本机工具已就绪。请先导入本人会话。')).catch(() => feedback('连接失败，请从启动窗口的完整地址重新打开。', true));
setInterval(() => { if (token && !busy) refresh().catch(() => feedback('本机服务已断开，请检查启动窗口。', true)); }, 15000);
