import { mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class Store {
  db: DatabaseSync;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "state.sqlite"));
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
    this.db.exec("CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }
  get<T>(key: string): T | undefined {
    const value = this.db.prepare("SELECT value FROM records WHERE key=?").get(key)?.value;
    return typeof value === "string" ? JSON.parse(value) as T : undefined;
  }
  set<T>(key: string, value: T) {
    this.db.prepare("INSERT INTO records VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(key, JSON.stringify(value));
  }
  entries<T>(prefix: string): [string, T][] {
    return this.db.prepare("SELECT key,value FROM records WHERE substr(key,1,?)=? ORDER BY key")
      .all(prefix.length, prefix).map(row => [String(row.key), JSON.parse(String(row.value)) as T]);
  }
  atomic<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  close() { this.db.close(); }
}

export function exclusive(dir: string): DatabaseSync {
  // SQLite's OS lock is released on crash and cannot be taken over by PID reuse.
  const lock = new DatabaseSync(join(dir, "supervisor-lock.sqlite"));
  try { lock.exec("BEGIN EXCLUSIVE"); } catch {
    lock.close();
    throw Error("A supervisor already owns this state directory");
  }
  return lock;
}
export function openLog(dir: string) {
  return openSync(join(dir, "orchestrator.log"), "a", 0o600);
}
