import { AsyncLocalStorage } from 'node:async_hooks';
import Database from 'better-sqlite3';
import type { SqlStore, SqlValue } from '../../src/store.js';

function toDb(params: SqlValue[]): unknown[] {
  return params.map((p) => (p instanceof Uint8Array ? Buffer.from(p) : p));
}

function fromDb<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    // Normalize Buffer to a plain Uint8Array, as other adapters return.
    out[k] = Buffer.isBuffer(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice() : v;
  }
  return out as T;
}

/** In-memory better-sqlite3 adapter for tests. Transactions nest via SAVEPOINT. */
export function openMemoryStore(): SqlStore {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  let counter = 0;
  let tail: Promise<void> = Promise.resolve();
  const inTx = new AsyncLocalStorage<boolean>();

  return {
    async exec(sql, params = []) {
      const r = db.prepare(sql).run(...toDb(params));
      return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) };
    },
    async query<T = Record<string, SqlValue>>(sql: string, params: SqlValue[] = []) {
      const rows = db.prepare(sql).all(...toDb(params)) as Record<string, unknown>[];
      return rows.map((r) => fromDb<T>(r));
    },
    async transaction<T>(fn: () => Promise<T>) {
      // Nested call inside a running transaction (same async chain): run in the outer one, no waiting.
      if (inTx.getStore()) return runSavepoint(fn);
      // Top-level calls are serialized FIFO.
      const prev = tail;
      let release!: () => void;
      tail = new Promise<void>((r) => (release = r));
      await prev;
      try {
        return await inTx.run(true, () => runSavepoint(fn));
      } finally {
        release();
      }
    },
  };

  async function runSavepoint<T>(fn: () => Promise<T>): Promise<T> {
    const name = `sp_${counter++}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = await fn();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (err) {
      // Separate blocks: a failed rollback must not skip the release, nor mask the original error.
      try {
        db.exec(`ROLLBACK TO ${name}`);
      } catch {
        // ignored on purpose
      }
      try {
        db.exec(`RELEASE ${name}`);
      } catch {
        // ignored on purpose
      }
      throw err;
    }
  }
}
