// Minimal SQL adapter so the same Store runs on Cloudflare D1 and on local SQLite.
export interface SqlDb {
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
  exec(sql: string): Promise<void>;
}

/** D1 binds only null, number, string, boolean and ArrayBuffer. Anything else raised D1_TYPE_ERROR and aborted the
 *  whole engine step: undefined becomes null, objects and arrays become JSON, bigint a number, Date an ISO string. */
export function d1Value(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof Date) return v.toISOString();
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return v;
  return JSON.stringify(v);
}

export function d1Adapter(db: D1Database): SqlDb {
  return {
    async all<T>(sql: string, params: unknown[] = []) {
      const r = await db.prepare(sql).bind(...params.map(d1Value)).all<T>();
      return r.results ?? [];
    },
    async run(sql, params = []) { await db.prepare(sql).bind(...params.map(d1Value)).run(); },
    async exec(sql) {
      // D1 exec() wants one statement per line; split on semicolons instead.
      for (const stmt of sql.split(/;\s*\n/).map(s => s.trim()).filter(Boolean)) {
        await db.prepare(stmt.replace(/--.*$/gm, '')).run();
      }
    },
  };
}
