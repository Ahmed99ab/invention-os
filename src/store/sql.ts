// Minimal SQL adapter so the same Store runs on Cloudflare D1 and on local SQLite.
export interface SqlDb {
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
  exec(sql: string): Promise<void>;
}

export function d1Adapter(db: D1Database): SqlDb {
  return {
    async all<T>(sql: string, params: unknown[] = []) {
      const r = await db.prepare(sql).bind(...params.map(v => v === undefined ? null : v)).all<T>();
      return r.results ?? [];
    },
    async run(sql, params = []) { await db.prepare(sql).bind(...params.map(v => v === undefined ? null : v)).run(); },
    async exec(sql) {
      // D1 exec() wants one statement per line; split on semicolons instead.
      for (const stmt of sql.split(/;\s*\n/).map(s => s.trim()).filter(Boolean)) {
        await db.prepare(stmt.replace(/--.*$/gm, '')).run();
      }
    },
  };
}
