import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, POLL_MS } from './store.ts';
import { WindowsVault } from './vault.ts';
import { VerificationEngine } from './engine.ts';
import { createAdminServer } from './http.ts';
import { safeMessage } from './model.ts';

// 固定在项目目录下，不读取工作目录以外的凭据，也不将运行数据放进系统用户目录。
const runtime = fileURLToPath(new URL('../runtime/', import.meta.url));
const store = new Store(join(runtime, 'verification.sqlite'));
const vault = new WindowsVault(join(runtime, 'secrets.dpapi'));
const engine = new VerificationEngine(store, vault);
try {
  const admin = await createAdminServer(engine, runtime);
  console.log('智慧思政 · 第一阶段验证工具');
  console.log('在这台电脑的浏览器打开：');
  console.log(admin.url);
  console.log('此地址含临时管理口令，只供本机使用。Ctrl+C 退出。');
  const poll = () => { void engine.check().catch(error => console.error(safeMessage(error))); };
  const timer = setInterval(poll, POLL_MS);
  poll();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    admin.server.close();
    void engine.drain().finally(() => { store.close(); process.exit(0); });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (error) {
  store.close();
  console.error((error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? '端口 48765 已被占用，请先关闭另一份验证工具。' : safeMessage(error));
  process.exitCode = 1;
}
