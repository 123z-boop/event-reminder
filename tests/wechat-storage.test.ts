import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { decompressSnappy, logRecords, maskedCrc32c, readSchoolSessionFromLeveldb, readWindowsWechatSession } from '../src/wechat-storage.ts';
import { SafeError } from '../src/model.ts';

const session = { token: 'fixture-school-token-not-real', studentId: 'fixture-student' };
const key = (name: string, origin = 'https://nxg.zwu.edu.cn') => Buffer.from(`_${origin}\0\x01${name}`);
const latin = (text: string) => Buffer.concat([Buffer.from([1]), Buffer.from(text, 'latin1')]);
const wide = (text: string) => Buffer.concat([Buffer.from([0]), Buffer.from(text, 'utf16le')]);
const info = (id = session.studentId) => wide(JSON.stringify({ id, name: '仅测试用中文' }));
type Entry = { key: Buffer; value: Buffer | null; sequence?: bigint };

function variable(input: number | bigint): Buffer {
  let value = BigInt(input); const bytes: number[] = [];
  do { bytes.push(Number(value & 127n) | (value > 127n ? 128 : 0)); value >>= 7n; } while (value);
  return Buffer.from(bytes);
}
function field(value: Buffer): Buffer { return Buffer.concat([variable(value.length), value]); }
function checksum(data: Buffer): number {
  // Independent bit-at-a-time Castagnoli reference for fixture checksums.
  let crc = 0xffffffff;
  for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0); }
  crc = (~crc) >>> 0; return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0;
}
function physicalLog(payloads: Buffer[]): Buffer {
  const chunks: Buffer[] = []; let offset = 0;
  for (const payload of payloads) {
    let position = 0; let first = true;
    do {
      let room = 32768 - offset % 32768;
      if (room < 7) { chunks.push(Buffer.alloc(room)); offset += room; room = 32768; }
      const length = Math.min(payload.length - position, room - 7);
      const last = position + length === payload.length;
      const type = first ? last ? 1 : 2 : last ? 4 : 3;
      const fragment = payload.subarray(position, position + length); const header = Buffer.alloc(7);
      header.writeUInt32LE(checksum(Buffer.concat([Buffer.from([type]), fragment]))); header.writeUInt16LE(length, 4); header[6] = type;
      chunks.push(header, fragment); offset += 7 + length; position += length; first = false;
    } while (position < payload.length);
  }
  return Buffer.concat(chunks);
}
function batch(entries: Entry[], sequence = 1n): Buffer {
  const header = Buffer.alloc(12); header.writeBigUInt64LE(sequence); header.writeUInt32LE(entries.length, 8);
  return Buffer.concat([header, ...entries.map(entry => Buffer.concat([Buffer.from([entry.value === null ? 0 : 1]), field(entry.key), ...(entry.value === null ? [] : [field(entry.value)])]))]);
}
function internal(entry: Entry): Buffer {
  const tag = Buffer.alloc(8); tag.writeBigUInt64LE(((entry.sequence ?? 1n) << 8n) | BigInt(entry.value === null ? 0 : 1)); return Buffer.concat([entry.key, tag]);
}
function block(entries: Array<[Buffer, Buffer]>): Buffer {
  const parts: Buffer[] = []; let previous: Buffer = Buffer.alloc(0);
  for (const [key, value] of entries) {
    let shared = 0; while (shared < previous.length && shared < key.length && previous[shared] === key[shared]) shared++;
    parts.push(variable(shared), variable(key.length - shared), variable(value.length), key.subarray(shared), value); previous = key;
  }
  const restart = Buffer.alloc(8); restart.writeUInt32LE(1, 4); parts.push(restart); return Buffer.concat(parts);
}
function snappyLiteral(data: Buffer): Buffer {
  if (data.length <= 60) return Buffer.concat([variable(data.length), Buffer.from([(data.length - 1) << 2]), data]);
  const length = Buffer.alloc(4); length.writeUInt32LE(data.length - 1);
  return Buffer.concat([variable(data.length), Buffer.from([63 << 2]), length, data]);
}
function diskBlock(data: Buffer, compressed = false): Buffer {
  const payload = compressed ? snappyLiteral(data) : data; const type = compressed ? 1 : 0;
  const trailer = Buffer.alloc(5); trailer[0] = type; trailer.writeUInt32LE(checksum(Buffer.concat([payload, Buffer.from([type])])), 1);
  return Buffer.concat([payload, trailer]);
}
function table(entries: Entry[], compressed = true): Buffer {
  const data = diskBlock(block(entries.map(entry => [internal(entry), entry.value ?? Buffer.alloc(0)])), compressed);
  const handle = Buffer.concat([variable(0), variable(data.length - 5)]);
  const index = diskBlock(block([[internal(entries[entries.length - 1]), handle]]));
  const footer = Buffer.alloc(48); Buffer.concat([variable(0), variable(0), variable(data.length), variable(index.length - 5)]).copy(footer);
  footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40); return Buffer.concat([data, index, footer]);
}
async function fixture(options: { logs?: Array<[number, Buffer[]]>; tableEntries?: Entry[]; deletedTable?: boolean; appDirectory?: string } = {}) {
  let directory = options.appDirectory;
  if (!directory) { await mkdir(resolve('runtime/test-tmp'), { recursive: true }); directory = await mkdtemp(resolve('runtime/test-tmp/wechat-')); }
  await mkdir(directory, { recursive: true });
  const manifest: Buffer[] = [variable(1), field(Buffer.from('leveldb.BytewiseComparator')), variable(2), variable(10)];
  if (options.tableEntries) {
    const data = table(options.tableEntries); await writeFile(join(directory, '000001.ldb'), data);
    manifest.push(variable(7), variable(0), variable(1), variable(data.length), field(internal(options.tableEntries[0])), field(internal(options.tableEntries.at(-1)!)));
    if (options.deletedTable) manifest.push(variable(6), variable(0), variable(1));
  }
  await writeFile(join(directory, 'CURRENT'), 'MANIFEST-000003\n');
  await writeFile(join(directory, 'MANIFEST-000003'), physicalLog([Buffer.concat(manifest)]));
  for (const [number, payloads] of options.logs ?? []) await writeFile(join(directory, String(number).padStart(6, '0') + '.log'), physicalLog(payloads));
  return directory;
}
async function cleanup(directory: string) {
  const root = await realpath(resolve('runtime/test-tmp')); const target = await realpath(directory);
  if (!target.toLowerCase().startsWith((root + sep).toLowerCase())) throw new Error('Unsafe fixture cleanup');
  await rm(target, { recursive: true, force: true });
}
const credentials: Entry[] = [{ key: key('token'), value: latin(session.token), sequence: 1n }, { key: key('teaInfo'), value: info(), sequence: 2n }];

test('CRC32C 使用已知标准向量，支持 Snappy 三种复制与扩展文字长度', () => {
  assert.equal(maskedCrc32c(Buffer.from('123456789')), 0xc78ab0e5);
  for (const suffix of [[1, 2], [14, 2, 0], [15, 2, 0, 0, 0]]) assert.equal(decompressSnappy(Buffer.from([7, 8, 120, 97, 98, ...suffix])).toString(), 'xababab');
  assert.equal(decompressSnappy(Buffer.concat([Buffer.from([61, 240, 60]), Buffer.alloc(61, 97)])).toString(), 'a'.repeat(61));
});
test('拒绝截断、越界复制和超大 Snappy 输出，不回显内容', () => {
  for (const data of [[7, 8, 120], [7, 8, 120, 97, 98, 1, 0], [7, 8, 120, 97, 98, 1, 9], [255, 255, 255, 255, 15]]) assert.throws(() => decompressSnappy(Buffer.from(data)), SafeError);
});
test('跨 32KB 日志分片正确拼接，未完成尾记录不会当成完整记录', () => {
  const payload = Buffer.alloc(80000, 97); const log = physicalLog([Buffer.from('before'), payload, Buffer.from('after')]);
  assert.deepEqual([...logRecords(log)], [Buffer.from('before'), payload, Buffer.from('after')]);
  assert.deepEqual([...logRecords(log.subarray(0, -2))], [Buffer.from('before'), payload]);
  const corrupt = Buffer.from(log); corrupt[8] ^= 1; assert.throws(() => [...logRecords(corrupt)], SafeError);
});
test('从活动 WAL 读取目标站点字段，中文 UTF16 正常，其他站点凭据不混入', async () => {
  const directory = await fixture({ logs: [[10, [batch([...credentials, { key: key('token', 'https://other.example'), value: latin('unrelated-secret') }])]]] });
  try { const result = await readSchoolSessionFromLeveldb(directory); assert.deepEqual(result?.session, session); assert.equal(JSON.stringify(result).includes('unrelated-secret'), false); }
  finally { await cleanup(directory); }
});
test('从压缩 SSTable 读取凭据，不打开源数据库锁，也不写入源文件', async () => {
  const directory = await fixture({ tableEntries: credentials });
  try {
    const before = await readFile(join(directory, 'MANIFEST-000003'));
    assert.deepEqual((await readSchoolSessionFromLeveldb(directory))?.session, session);
    assert.deepEqual(await readFile(join(directory, 'MANIFEST-000003')), before);
    await assert.rejects(readFile(join(directory, 'LOCK')), { code: 'ENOENT' });
  } finally { await cleanup(directory); }
});
test('忽略已淘汰的 SSTable 和旧 WAL，不恢复用户已清除的历史会话', async () => {
  const directory = await fixture({ tableEntries: credentials, deletedTable: true, logs: [[2, [batch(credentials, 100n)]]] });
  try { assert.equal(await readSchoolSessionFromLeveldb(directory), null); } finally { await cleanup(directory); }
});
test('最新删除记录优先于 SSTable 旧值，重新授权后的新值才可恢复', async () => {
  const directory = await fixture({ tableEntries: credentials, logs: [[10, [batch([{ key: key('token'), value: null }], 3n)]]] });
  try {
    assert.equal(await readSchoolSessionFromLeveldb(directory), null);
    await writeFile(join(directory, '000011.log'), physicalLog([batch(credentials, 4n)]));
    assert.deepEqual((await readSchoolSessionFromLeveldb(directory))?.session, session);
  } finally { await cleanup(directory); }
});
test('Origin 元数据删除不能复用旧凭据；只有其他站点的数据不产生会话', async () => {
  for (const entries of [[{ key: Buffer.from('META:https://nxg.zwu.edu.cn'), value: null }], [{ key: key('token'), value: null }, { key: key('teaInfo'), value: null }, { key: key('token', 'https://other.example'), value: latin('other-secret') }]]) {
    const directory = await fixture({ tableEntries: credentials, logs: [[10, [batch(entries, 10n)]]] });
    try { assert.equal(await readSchoolSessionFromLeveldb(directory), null); } finally { await cleanup(directory); }
  }
});
test('CURRENT 中的目录穿越和损坏的校验和均拒绝读取', async () => {
  const directory = await fixture({ logs: [[10, [batch(credentials)]]] });
  try { await writeFile(join(directory, 'CURRENT'), '../../outside'); await assert.rejects(readSchoolSessionFromLeveldb(directory), SafeError); }
  finally { await cleanup(directory); }
});
test('Windows 自动发现范围限定于本人微信网页目录，多账号不自动选择', { skip: process.platform !== 'win32' }, async () => {
  const appData = await fixture();
  try {
    const profiles = join(appData, 'Tencent/xwechat/radium/web/profiles');
    await fixture({ appDirectory: join(profiles, 'multitab_one/Local Storage/leveldb'), logs: [[10, [batch(credentials)]]] });
    assert.deepEqual(await readWindowsWechatSession(appData), session);
    await fixture({ appDirectory: join(profiles, 'multitab_two/Local Storage/leveldb'), logs: [[10, [batch([{ key: key('token'), value: latin('second-fixture-token') }, { key: key('teaInfo'), value: info('different-fixture-person') }])]]] });
    await assert.rejects(readWindowsWechatSession(appData), error => error instanceof SafeError && error.message.includes('多个智慧思政账号') && !error.message.includes('different-fixture-person'));
  } finally { await cleanup(appData); }
});
