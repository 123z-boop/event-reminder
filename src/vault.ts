import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { SafeError, type Secrets, type Vault } from './model.ts';

function dpapi(operation: 'protect' | 'unprotect', bytes: Buffer): Promise<Buffer> {
  if (process.platform !== 'win32') throw new SafeError('INVALID_INPUT', '凭据保存目前仅支持 Windows 当前用户 DPAPI，请在校园网 Windows 电脑运行。');
  const method = operation === 'protect' ? 'Protect' : 'Unprotect';
  const script = `Add-Type -AssemblyName System.Security; $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd()); $result = [System.Security.Cryptography.ProtectedData]::${method}($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))`;
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), 15_000);
    child.stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));
    // 不转发 PowerShell 的输出诊断，防止运行环境把输入内容混入错误日志。
    child.stderr.resume();
    child.on('error', () => { clearTimeout(timer); reject(new SafeError('INVALID_INPUT', 'Windows 凭据加密组件不可用。')); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new SafeError('INVALID_INPUT', '无法读取或保存凭据，请使用最初导入会话的 Windows 用户运行。'));
      else resolve(Buffer.from(Buffer.concat(chunks).toString().trim(), 'base64'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(bytes.toString('base64'));
  });
}

export class WindowsVault implements Vault {
  path: string;
  private tail: Promise<void> = Promise.resolve();
  constructor(path: string) { this.path = path; }

  async read(): Promise<Secrets> {
    await this.tail;
    return this.readFile();
  }

  private async readFile(): Promise<Secrets> {
    let data: Buffer;
    try { data = await readFile(this.path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
    try { return JSON.parse((await dpapi('unprotect', data)).toString('utf8')) as Secrets; }
    catch { throw new SafeError('INVALID_INPUT', '本机凭据无法解密，请使用原 Windows 用户，或清除凭据后重新导入。'); }
  }

  async update(change: (secrets: Secrets) => Secrets): Promise<void> {
    const operation = this.tail.then(async () => {
      const secrets = change(await this.readFile());
      const encrypted = await dpapi('protect', Buffer.from(JSON.stringify(secrets)));
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(this.path + '.tmp', encrypted, { mode: 0o600 });
      await rename(this.path + '.tmp', this.path);
    });
    this.tail = operation.catch(() => {});
    await operation;
  }
}
