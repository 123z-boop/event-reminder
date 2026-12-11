import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const nonce = randomBytes(18).toString('hex');
const directory = fileURLToPath(new URL('../runtime/reports/', import.meta.url));
const port = 48766;
const server = createServer((request, response) => {
  if (request.method !== 'GET' || request.url !== `/${nonce}`) { response.writeHead(404); response.end(); return; }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>校园网连接测试</title><h1>已连接到电脑</h1><p>请确认此页面是在本人的 iPhone 上打开。此结果仅验证网络路径，不代表 iOS App 的 HTTPS 配对已通过。</p>');
  void mkdir(directory, { recursive: true }).then(() => writeFile(join(directory, 'phone-probe-latest.json'), JSON.stringify({
    at: new Date().toISOString(), pageReached: true, deviceIdentityVerified: false,
    note: '需本人确认从 iPhone 打开；不代表 HTTPS、原生 App 或校外访问已验证。',
  }, null, 2))).catch(() => console.error('网络已连通，但本机报告写入失败。'));
});
server.on('error', () => { console.error('无法启动手机连接测试，请检查端口 48766 是否被占用。'); process.exitCode = 1; });
server.listen(port, '0.0.0.0', () => {
  console.log('临时手机网络测试，只提供无凭据的测试页面，5 分钟后关闭。');
  console.log('保持 iPhone 在校园网中，用 Safari 打开其中一个地址：');
  for (const entries of Object.values(networkInterfaces())) for (const entry of entries ?? []) {
    if (entry.family === 'IPv4' && !entry.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address)) console.log(`http://${entry.address}:${port}/${nonce}`);
  }
  console.log('若防火墙拦截，可手动允许此测试端口。工具不会修改防火墙。');
  setTimeout(() => server.close(), 5 * 60 * 1000).unref();
});
process.on('SIGINT', () => server.close());
