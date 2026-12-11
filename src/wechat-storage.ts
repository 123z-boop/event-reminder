// Read-only LevelDB snapshot reader. Never opens the source DB for writing,
// creates a LOCK, copies profiles, or returns records from another origin.
// Formats: github.com/google/leveldb/doc/{log_format,table_format}.md;
// github.com/google/snappy/blob/main/format_description.txt.
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { SafeError, parseSession, type Session } from './model.ts';

const MAX_FILE = 32 * 1024 * 1024;
const MAX_BLOCK = 16 * 1024 * 1024;
const ORIGIN = 'https://nxg.zwu.edu.cn';
const PREFIX = Buffer.from(`_${ORIGIN}\0`);
const META = Buffer.from(`META:${ORIGIN}`);
function invalid(): never { throw new SafeError('INVALID_INPUT', '微信网页存储尚未稳定或格式不支持，请关闭活动网页后重试；无需退出微信账号。'); }

class Cursor {
  data: Buffer;
  position = 0;
  constructor(data: Buffer) { this.data = data; }
  take(length: number): Buffer {
    if (!Number.isSafeInteger(length) || length < 0 || this.position + length > this.data.length) invalid();
    const value = this.data.subarray(this.position, this.position + length); this.position += length; return value;
  }
  byte(): number { return this.take(1)[0]; }
  variable(): bigint {
    let result = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = this.byte();
      if (shift === 63n && byte > 1) invalid();
      result |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return result;
    }
    return invalid();
  }
  number(): number { const value = this.variable(); if (value > BigInt(Number.MAX_SAFE_INTEGER)) invalid(); return Number(value); }
  string(): Buffer { return this.take(this.number()); }
  get done(): boolean { return this.position === this.data.length; }
}

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
  return crc >>> 0;
});
export function maskedCrc32c(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  crc = (~crc) >>> 0;
  return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0;
}

export function decompressSnappy(data: Buffer): Buffer {
  const cursor = new Cursor(data);
  const expected = cursor.number();
  if (expected > MAX_BLOCK) invalid();
  const output = Buffer.alloc(expected);
  let written = 0;
  while (!cursor.done && written < expected) {
    const tag = cursor.byte(); const type = tag & 3;
    if (type === 0) {
      const size = tag >>> 2;
      const length = size < 60 ? size + 1 : cursor.take(size - 59).readUIntLE(0, size - 59) + 1;
      if (written + length > expected) invalid();
      cursor.take(length).copy(output, written); written += length;
    } else {
      const length = type === 1 ? ((tag >>> 2) & 7) + 4 : (tag >>> 2) + 1;
      const offset = type === 1 ? ((tag & 224) << 3) | cursor.byte()
        : type === 2 ? cursor.take(2).readUInt16LE() : cursor.take(4).readUInt32LE();
      if (offset <= 0 || offset > written || written + length > expected) invalid();
      for (let index = 0; index < length; index++) { output[written] = output[written - offset]; written++; }
    }
  }
  if (written !== expected || !cursor.done) invalid();
  return output;
}

export function* logRecords(data: Buffer): Generator<Buffer> {
  let position = 0; let fragments: Buffer[] | null = null; let total = 0;
  while (position < data.length) {
    const remaining = 32768 - position % 32768;
    if (remaining < 7) { position += remaining; continue; }
    if (position + 7 > data.length) break; // A live writer may leave an unfinished tail.
    const crc = data.readUInt32LE(position); const length = data.readUInt16LE(position + 4); const type = data[position + 6];
    if (!crc && !length && !type) { position += remaining; fragments = null; continue; }
    if (length > remaining - 7) invalid();
    if (position + 7 + length > data.length) break;
    const payload = data.subarray(position + 7, position + 7 + length);
    if (maskedCrc32c(data.subarray(position + 6, position + 7 + length)) !== crc) invalid();
    position += 7 + length;
    if (type === 1) { fragments = null; yield payload; }
    else if (type === 2) { fragments = [payload]; total = length; }
    else if ((type === 3 || type === 4) && fragments) {
      total += length; if (total > MAX_FILE) invalid(); fragments.push(payload);
      if (type === 4) { yield Buffer.concat(fragments); fragments = null; }
    } else invalid();
  }
}

function* blockEntries(data: Buffer): Generator<[Buffer, Buffer]> {
  if (data.length < 8) invalid();
  const count = data.readUInt32LE(data.length - 4);
  if (count < 1 || count > (data.length - 4) / 4) invalid();
  const end = data.length - 4 - count * 4;
  for (let index = 0; index < count; index++) if (data.readUInt32LE(end + index * 4) > end) invalid();
  const cursor = new Cursor(data.subarray(0, end)); let previous = Buffer.alloc(0);
  while (!cursor.done) {
    const shared = cursor.number(); const suffixLength = cursor.number(); const valueLength = cursor.number();
    if (shared > previous.length) invalid();
    const key = Buffer.concat([previous.subarray(0, shared), cursor.take(suffixLength)]);
    const value = cursor.take(valueLength); previous = key; yield [key, value];
  }
}

function tableBlock(file: Buffer, cursor: Cursor): Buffer {
  const offset = cursor.number(); const length = cursor.number();
  if (length > MAX_FILE || offset + length + 5 > file.length - 48) invalid();
  const type = file[offset + length];
  const payload = file.subarray(offset, offset + length);
  if (maskedCrc32c(file.subarray(offset, offset + length + 1)) !== file.readUInt32LE(offset + length + 1)) invalid();
  if (type === 0) return payload;
  if (type === 1) return decompressSnappy(payload);
  return invalid();
}

export function* tableEntries(file: Buffer): Generator<[Buffer, bigint, Buffer | null]> {
  if (file.length < 48 || file.readBigUInt64LE(file.length - 8) !== 0xdb4775248b80fb57n) invalid();
  const footer = new Cursor(file.subarray(file.length - 48));
  footer.variable(); footer.variable(); // metaindex handle
  const index = tableBlock(file, footer);
  for (const [, handle] of blockEntries(index)) {
    const handleCursor = new Cursor(handle); const block = tableBlock(file, handleCursor);
    if (!handleCursor.done) invalid();
    for (const [internalKey, value] of blockEntries(block)) {
      if (internalKey.length < 8) invalid();
      const tag = internalKey.readBigUInt64LE(internalKey.length - 8); const type = Number(tag & 255n);
      if (type !== 0 && type !== 1) invalid();
      yield [internalKey.subarray(0, -8), tag >> 8n, type === 1 ? value : null];
    }
  }
}

interface Version { tables: Set<string>; log: bigint; previousLog: bigint; }
function manifestVersion(data: Buffer): Version {
  const version: Version = { tables: new Set(), log: 0n, previousLog: 0n };
  let records = 0;
  for (const payload of logRecords(data)) {
    records++; const cursor = new Cursor(payload);
    while (!cursor.done) {
      const tag = cursor.number();
      switch (tag) {
        case 1: if (cursor.string().toString() !== 'leveldb.BytewiseComparator') invalid(); break;
        case 2: version.log = cursor.variable(); break;
        case 3: case 4: cursor.variable(); break;
        case 5: cursor.number(); cursor.string(); break;
        case 6: cursor.number(); version.tables.delete(cursor.variable().toString()); break;
        case 7: {
          cursor.number(); const number = cursor.variable(); cursor.variable(); cursor.string(); cursor.string();
          version.tables.add(number.toString()); break;
        }
        case 9: version.previousLog = cursor.variable(); break;
        default: invalid();
      }
    }
  }
  if (!records || version.log === 0n) invalid();
  return version;
}

function* batchEntries(data: Buffer): Generator<[Buffer, bigint, Buffer | null]> {
  if (data.length < 12) invalid();
  const sequence = data.readBigUInt64LE(); const count = data.readUInt32LE(8);
  const cursor = new Cursor(data.subarray(12));
  if (count > data.length) invalid();
  for (let index = 0; index < count; index++) {
    const type = cursor.byte(); const key = cursor.string();
    if (type !== 0 && type !== 1) invalid();
    yield [key, sequence + BigInt(index), type === 1 ? cursor.string() : null];
  }
  if (!cursor.done) invalid();
}

function chromiumString(value: Buffer): string {
  if (!value.length) invalid();
  if (value[0] === 1) return value.subarray(1).toString('latin1');
  if (value[0] === 0 && value.length % 2 === 1) return value.subarray(1).toString('utf16le');
  return invalid();
}
interface Field { sequence: bigint; value: Buffer | null; }
export async function readSchoolSessionFromLeveldb(directory: string): Promise<{ session: Session; modifiedAt: number } | null> {
  const snapshots = new Map<string, { size: number; mtimeMs: number }>();
  let total = 0;
  const read = async (name: string): Promise<Buffer> => {
    if (!/^(CURRENT|MANIFEST-\d+|\d+\.(?:ldb|sst|log))$/.test(name)) invalid();
    const path = join(directory, name); const info = await lstat(path);
    total += info.size;
    if (!info.isFile() || info.size > MAX_FILE || total > 128 * 1024 * 1024) invalid();
    const data = await readFile(path);
    if (data.length !== info.size) invalid();
    snapshots.set(name, { size: info.size, mtimeMs: info.mtimeMs });
    return data;
  };
  const current = (await read('CURRENT')).toString('ascii').trim();
  if (!/^MANIFEST-\d+$/.test(current)) invalid();
  const version = manifestVersion(await read(current));
  const fields = new Map<string, Field>();
  const accept = (key: Buffer, sequence: bigint, value: Buffer | null) => {
    let name: string;
    if (key.equals(META)) name = 'META';
    else {
      if (!key.subarray(0, PREFIX.length).equals(PREFIX)) return;
      name = chromiumString(key.subarray(PREFIX.length));
      if (name !== 'token' && name !== 'teaInfo') return;
    }
    const previous = fields.get(name);
    if (!previous || sequence > previous.sequence) fields.set(name, { sequence, value });
  };
  const files = await readdir(directory);
  for (const number of version.tables) {
    const base = number.padStart(6, '0');
    const name = files.includes(base + '.ldb') ? base + '.ldb' : base + '.sst';
    for (const [key, sequence, value] of tableEntries(await read(name))) accept(key, sequence, value);
  }
  for (const name of files) {
    if (!/^\d+\.log$/.test(name)) continue;
    const number = BigInt(name.split('.')[0]);
    if (number < version.log && number !== version.previousLog) continue;
    for (const batch of logRecords(await read(name))) for (const [key, sequence, value] of batchEntries(batch)) accept(key, sequence, value);
  }
  for (const [name, before] of snapshots) {
    const after = await stat(join(directory, name));
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) invalid();
  }
  const token = fields.get('token'); const info = fields.get('teaInfo'); const metadata = fields.get('META');
  if (!token?.value || !info?.value || (metadata?.value === null && metadata.sequence >= token.sequence)) return null;
  let person: unknown;
  try { person = JSON.parse(chromiumString(info.value)); } catch { return null; }
  if (!person || typeof person !== 'object' || Array.isArray(person)) return null;
  const session = parseSession({ token: chromiumString(token.value), studentId: (person as Record<string, unknown>).id });
  return { session, modifiedAt: Math.max(...[...snapshots.values()].map(item => item.mtimeMs)) };
}

export async function readWindowsWechatSession(appData = process.env.APPDATA): Promise<Session> {
  if (process.platform !== 'win32' || !appData) throw new SafeError('INVALID_INPUT', '此导入方式需要在本人登录微信的 Windows 用户下运行。');
  const candidates: string[] = [];
  const profilesRoot = join(appData, 'Tencent', 'xwechat', 'radium', 'web', 'profiles');
  try {
    const root = await realpath(profilesRoot);
    const profiles = await readdir(root, { withFileTypes: true });
    for (const profile of profiles.slice(0, 100)) {
      if (!profile.isDirectory() || profile.isSymbolicLink()) continue;
      try {
        const directory = await realpath(join(root, profile.name, 'Local Storage', 'leveldb'));
        if (directory.toLowerCase().startsWith((root + sep).toLowerCase())) candidates.push(directory);
      } catch { /* Not every profile contains local storage. */ }
    }
  } catch { /* Fall through to the legacy profile paths. */ }
  for (const localStorage of ['Local Storage', 'LocalStorage']) {
    try { candidates.push(await realpath(join(appData, 'Tencent', 'WeChat', 'xweb', 'web_ng', localStorage, 'leveldb'))); } catch {}
  }
  const sessions: Array<{ session: Session; modifiedAt: number }> = [];
  let unreadable = 0;
  for (const candidate of candidates) {
    try { const found = await readSchoolSessionFromLeveldb(candidate); if (found) sessions.push(found); }
    catch { unreadable++; }
  }
  if (!sessions.length) {
    throw new SafeError('INVALID_INPUT', unreadable ? '暂时无法读取有效的智慧思政会话。请在电脑微信重新打开活动页，加载完成后关闭该网页，再点击导入。'
      : '未找到智慧思政登录状态。请使用当前 Windows 用户的电脑微信登录并打开活动页，再点击导入。');
  }
  if (new Set(sessions.map(item => item.session.studentId)).size !== 1) throw new SafeError('INVALID_INPUT', '检测到多个智慧思政账号，无法自动确定本人账号，请使用手动导入或先清理不再使用的网页会话。');
  sessions.sort((left, right) => right.modifiedAt - left.modifiedAt);
  return sessions[0].session;
}
