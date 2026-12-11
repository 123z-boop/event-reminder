import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SafeError, safeMessage } from './model.ts';
import type { VerificationEngine } from './engine.ts';
import { readWindowsWechatSession } from './wechat-storage.ts';

const webRoot = fileURLToPath(new URL('../web/', import.meta.url));
const securityHeaders = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

async function jsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new SafeError('INVALID_INPUT', '请求必须使用 JSON。');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 32_768) throw new SafeError('INVALID_INPUT', '输入超过大小限制。');
    chunks.push(Buffer.from(chunk));
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch { throw new SafeError('INVALID_INPUT', 'JSON 格式错误，请重新粘贴本人会话。'); }
}

export async function createAdminServer(engine: VerificationEngine, runtime: string, port = 48765, wechatReader = readWindowsWechatSession) {
  const accessToken = randomBytes(32).toString('hex');
  let origin = '';
  function respond(response: ServerResponse, code: number, value: unknown): void {
    response.writeHead(code, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(value));
  }
  const server = createServer((request, response) => {
    void (async () => {
      if (request.headers.host !== new URL(origin).host) return respond(response, 403, { error: '访问地址不匹配。' });
      const path = new URL(request.url ?? '/', origin).pathname;
      if (request.method === 'GET' && path === '/health') return respond(response, 200, { ok: true, phase: 'verification' });
      const files: Record<string, [string, string]> = {
        '/': ['index.html', 'text/html; charset=utf-8'],
        '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
        '/style.css': ['style.css', 'text/css; charset=utf-8'],
      };
      if (request.method === 'GET' && files[path]) {
        response.writeHead(200, { ...securityHeaders, 'Content-Type': files[path][1] });
        response.end(await readFile(join(webRoot, files[path][0])));
        return;
      }
      if (!path.startsWith('/api/')) return respond(response, 404, { error: '页面不存在。' });
      const provided = Buffer.from(request.headers.authorization ?? '');
      const expected = Buffer.from(`Bearer ${accessToken}`);
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return respond(response, 401, { error: '请从启动窗口的完整地址重新打开验证工具。' });
      if (request.headers.origin && request.headers.origin !== origin) return respond(response, 403, { error: '不接受来自其他网页的请求。' });
      if (request.method === 'GET' && path === '/api/status') return respond(response, 200, await engine.status());
      if (request.method === 'GET' && path === '/api/activities') return respond(response, 200, engine.store.activities());
      if (request.method === 'GET' && path === '/api/report') return respond(response, 200, await engine.report());
      if (request.method === 'DELETE' && path === '/api/session') { await engine.clearSession(); return respond(response, 200, { ok: true }); }
      if (request.method !== 'POST') return respond(response, 405, { error: '不支持的请求方式。' });
      const body = await jsonBody(request);
      switch (path) {
        case '/api/session/wechat': {
          if (body.confirmOwnAccount !== true) throw new SafeError('INVALID_INPUT', '请先确认电脑微信中登录的是本人账号。');
          const session = await wechatReader();
          return respond(response, 200, { attempt: await engine.importSession(session) });
        }
        case '/api/session':
          if (body.confirmOwnAccount !== true) throw new SafeError('INVALID_INPUT', '请确认导入的是本人账户的会话。');
          return respond(response, 200, { attempt: await engine.importSession(body.session) });
        case '/api/check': return respond(response, 200, { attempt: await engine.check() });
        case '/api/observation/start': await engine.startObservation(); return respond(response, 200, { ok: true });
        case '/api/observation/stop': engine.store.stopObservation(engine.now()); return respond(response, 200, { ok: true });
        case '/api/bark': await engine.saveBarkKey(body.deviceKey); return respond(response, 200, { ok: true });
        case '/api/bark/test': await engine.testBark(); return respond(response, 200, { ok: true, state: 'provider_accepted' });
        case '/api/report/export': {
          const directory = join(runtime, 'reports');
          await mkdir(directory, { recursive: true });
          const report = await engine.report();
          await writeFile(join(directory, 'verification-latest.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
          return respond(response, 200, { ok: true, path: 'runtime/reports/verification-latest.json' });
        }
        default: return respond(response, 404, { error: '接口不存在。' });
      }
    })().catch(error => {
      if (!response.headersSent) respond(response, error instanceof SafeError ? 400 : 500, { error: safeMessage(error) });
      else response.end();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Invalid listener');
  origin = `http://127.0.0.1:${address.port}`;
  return { server, origin, accessToken, url: `${origin}/#${accessToken}` };
}
