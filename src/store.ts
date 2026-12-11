import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Activity, Attempt } from './model.ts';

export const POLL_MS = 5 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export interface Observation { id: string; startedAt: string; durationMs: number; stoppedAt: string | null; }

export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS activities (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (
        id INTEGER PRIMARY KEY, at TEXT NOT NULL, outcome TEXT NOT NULL,
        payload TEXT NOT NULL, observation_id TEXT
      );
    `);
  }
  get<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM metadata WHERE key = ?').get(key);
    return row ? JSON.parse(String(row.value)) as T : null;
  }
  set(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
  }
  activities(): Activity[] {
    return this.db.prepare('SELECT payload FROM activities ORDER BY id').all().map(row => JSON.parse(String(row.payload)) as Activity);
  }
  record(attempt: Attempt, activities?: Activity[]): void {
    const observation = this.get<Observation>('observation');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (activities) {
        const statement = this.db.prepare('INSERT INTO activities(id,payload) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload');
        for (const item of activities) statement.run(item.id, JSON.stringify(item));
      }
      this.db.prepare('INSERT INTO attempts(at,outcome,payload,observation_id) VALUES (?,?,?,?)').run(
        attempt.at, attempt.outcome, JSON.stringify(attempt), observation && !observation.stoppedAt ? observation.id : null,
      );
      this.set('lastAttempt', attempt);
      if (attempt.outcome === 'success') this.set('lastSuccessAt', attempt.at);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  recentAttempts(): Attempt[] {
    return this.db.prepare('SELECT payload FROM attempts ORDER BY id DESC LIMIT 30').all().map(row => JSON.parse(String(row.payload)) as Attempt);
  }
  startObservation(now: Date, durationMs = DAY_MS): Observation {
    const observation: Observation = { id: randomUUID(), startedAt: now.toISOString(), durationMs, stoppedAt: null };
    this.set('observation', observation);
    return observation;
  }
  stopObservation(now: Date): void {
    const observation = this.get<Observation>('observation');
    if (observation && !observation.stoppedAt) this.set('observation', { ...observation, stoppedAt: now.toISOString() });
  }
  observationStatus(now: Date) {
    const observation = this.get<Observation>('observation');
    if (!observation) return null;
    const start = Date.parse(observation.startedAt);
    const finish = start + observation.durationMs;
    const end = Math.min(now.getTime(), observation.stoppedAt ? Date.parse(observation.stoppedAt) : now.getTime());
    // 首个截止时间后的检查计入覆盖，避免 5 分钟轮询的微小调度偏差使最后一段永远缺失。
    const rows = this.db.prepare('SELECT at,outcome FROM attempts WHERE observation_id=? AND at<=? ORDER BY at').all(observation.id, new Date(finish + POLL_MS).toISOString());
    const successes = rows.filter(row => row.outcome === 'success').map(row => Date.parse(String(row.at)));
    const points = [start, ...successes, Math.min(end, finish)].sort((a, b) => a - b);
    const maxGapMs = Math.max(0, ...points.slice(1).map((value, index) => value - points[index]));
    const elapsedMs = Math.max(0, end - start);
    const complete = elapsedMs >= observation.durationMs;
    const failedChecks = rows.filter(row => row.outcome !== 'success').length;
    const continuityPassed = complete && successes.length >= Math.ceil(observation.durationMs / POLL_MS)
      && maxGapMs <= 2 * POLL_MS && failedChecks === 0;
    return { ...observation, elapsedMs, deadlineAt: new Date(finish).toISOString(), complete,
      state: observation.stoppedAt ? 'stopped' : complete ? 'completed' : 'running',
      successfulChecks: successes.length, failedChecks, maxSuccessGapMs: maxGapMs, continuityPassed };
  }
  close(): void { this.db.close(); }
}
