export type SqlValue = string | number | null | Uint8Array;

/** Platform-neutral SQL storage; adapters (better-sqlite3, WebView SQLite) implement it. */
export interface SqlStore {
  exec(sql: string, params?: SqlValue[]): Promise<{ changes: number; lastInsertRowid: number }>;
  query<T = Record<string, SqlValue>>(sql: string, params?: SqlValue[]): Promise<T[]>;
  /**
   * Commits on resolve, rolls back on reject. Calls on the same store run one after
   * another (FIFO). A call made inside the fn of a running transaction (same async
   * call chain) is nested: it runs within the outer one without waiting (no deadlock)
   * and rolls back only its own part on failure. Parallel nested transactions inside
   * one transaction (e.g. Promise.all) are not supported: their savepoints interleave.
   * An fn that never settles blocks all later transactions on the store.
   */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}
