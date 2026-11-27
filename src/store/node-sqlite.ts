// Local SQLite adapter (Node 22+ built-in node:sqlite). Used for tests and the local CLI.
import { DatabaseSync } from 'node:sqlite';
import type { SqlDb } from './sql.js';

export function nodeSqlite(path = ':memory:'): SqlDb {
  const db = new DatabaseSync(path);
  const norm = (p: unknown[]) => p.map(v => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v)) as any[];
  return {
    async all<T>(sql: string, params: unknown[] = []) { return db.prepare(sql).all(...norm(params)) as T[]; },
    async run(sql, params = []) { db.prepare(sql).run(...norm(params)); },
    async exec(sql) { db.exec(sql); },
  };
}
