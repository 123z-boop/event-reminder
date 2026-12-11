import { lookup } from 'node:dns/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const report: Record<string, unknown> = { at: new Date().toISOString(), host: 'nxg.zwu.edu.cn', sessionUsed: false };
try { report.dns = (await lookup('nxg.zwu.edu.cn', { all: true })).map(row => row.address); }
catch { report.dns = 'failed'; }
try {
  const response = await fetch('https://nxg.zwu.edu.cn/zhxg/', { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  const body = await response.text();
  report.frontend = { httpStatus: response.status, expectedTitle: body.includes('智慧思政') };
} catch { report.frontend = { reachable: false, message: '无法通过正常 HTTPS 访问，请检查校园网或 VPN。' }; }
try {
  // 原站的只读列表接口。无会话、无学生 ID；不尝试授权 code，也不枚举账户。
  const response = await fetch('https://nxg.zwu.edu.cn/api/s/credit/getHdBmList', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'moduleId=&schoolTerm=&state=0',
  });
  let result: unknown;
  try { result = await response.json(); } catch { result = null; }
  const code = result && typeof result === 'object' ? (result as Record<string, unknown>).code : null;
  const authRequired = response.status === 401 || response.status === 403 || [-2, 401, 403, '-2', '401', '403'].includes(code as number | string);
  report.unauthenticatedRead = { httpStatus: response.status, authRequired, expectedAuthBoundaryObserved: authRequired };
} catch { report.unauthenticatedRead = { reachable: false }; }
const directory = fileURLToPath(new URL('../runtime/reports/', import.meta.url));
await mkdir(directory, { recursive: true });
await writeFile(join(directory, 'network-probe-latest.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
console.log('Report: runtime/reports/network-probe-latest.json');
console.log('This checks connectivity only. An authenticated personal session is still required.');
