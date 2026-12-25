// TS bridge between the Tauri frontend and the Rust adapter commands
// (src-tauri/src/{store,secrets,http_client}.rs). The invoke function is
// injected as a parameter so tests can run against fakes without Tauri.
//
// Value contract with the Rust side (see store.rs, http_client.rs):
// - SQL BLOB cells travel as a string "b64:" + base64 in both directions.
//   TEXT values with the same prefix cannot be represented at the boundary;
//   the core never produces them.
// - The http_request command maps transport failures to an Err(String) with a
//   "network:" prefix; the response travels as HttpRespDto (base64 body).
// - SecretStore commands use plain strings and an optional for missing values.
import { NetworkError } from '../../../clients/core/src/http';
import type { HttpClient, HttpRequest, HttpResponse } from '../../../clients/core/src/http';
import type { SecretStore } from '../../../clients/core/src/secrets';
import type { SqlStore, SqlValue } from '../../../clients/core/src/store';

export type InvokeFn = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

const BLOB_PREFIX = 'b64:';

// ---- base64 (byte-exact, strict; no Node modules and no DOM-only APIs) ----

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const DECODE: number[] = [];
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET.charCodeAt(i)] = i;

/** Decodes strict standard base64 (with or without padding). Throws on any deviation. */
export function base64ToBytes(s: string): Uint8Array {
  if (s.length % 4 !== 0) {
    throw new Error(`invalid base64 length (${s.length}, must be a multiple of 4)`);
  }
  // Padding must form a single run of at most 2 "=" at the very end.
  let padding = 0;
  while (padding < s.length && s.charCodeAt(s.length - 1 - padding) === 61) padding++;
  if (padding > 2) throw new Error('invalid base64: too much padding');
  for (let i = 0; i < s.length - padding; i++) {
    const char = s.charCodeAt(i);
    if (char === 61 || char > 127 || DECODE[char] === undefined) {
      throw new Error(`invalid base64 character at position ${i}`);
    }
  }
  const out = new Uint8Array((s.length / 4) * 3 - padding);
  let o = 0;
  for (let i = 0; i < s.length; i += 4, o += 3) {
    const last = i + 4 === s.length;
    const pad = last ? padding : 0;
    const n =
      (DECODE[s.charCodeAt(i)]! << 18) |
      (DECODE[s.charCodeAt(i + 1)]! << 12) |
      (pad >= 2 ? 0 : DECODE[s.charCodeAt(i + 2)]! << 6) |
      (pad >= 1 ? 0 : DECODE[s.charCodeAt(i + 3)]!);
    out[o] = (n >> 16) & 255;
    if (pad < 2) out[o + 1] = (n >> 8) & 255;
    if (pad < 1) out[o + 2] = n & 255;
  }
  return out;
}

/** Encodes to standard base64 with padding (empty input -> ""). */
export function bytesToBase64(b: Uint8Array): string {
  let out = '';
  const fullEnd = Math.floor(b.length / 3) * 3;
  for (let i = 0; i < fullEnd; i += 3) {
    const n = (b[i]! << 16) | (b[i + 1]! << 8) | b[i + 2]!;
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + ALPHABET[n & 63];
  }
  const rest = b.length - fullEnd;
  if (rest === 1) {
    const n = b[fullEnd]! << 16;
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + '==';
  } else if (rest === 2) {
    const n = (b[fullEnd]! << 16) | (b[fullEnd + 1]! << 8);
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + '=';
  }
  return out;
}

// ---- SQL store ----

// Rust ExecResult field names (serde emits snake_case; Tauri 2 does not
// rewrite command responses, it only camelCases command *arguments*).
interface ExecResultDto {
  changes: number;
  last_insert_rowid?: number;
  lastInsertRowid?: number;
}

type RowDto = Record<string, string | number | boolean | null>;

function toDtoValue(value: SqlValue): string | number | null {
  if (value instanceof Uint8Array) return BLOB_PREFIX + bytesToBase64(value);
  return value;
}

function fromDtoRow(row: RowDto): Record<string, SqlValue> {
  const out: Record<string, SqlValue> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] =
      typeof value === 'string' && value.startsWith(BLOB_PREFIX)
        ? base64ToBytes(value.slice(BLOB_PREFIX.length))
        : // Rust can hand over a SqlValueDto::Bool; SQLite maps booleans to
          // 0/1 like every parameter binding on that side.
          typeof value === 'boolean'
          ? (value ? 1 : 0)
          : value;
  }
  return out;
}

/**
 * SqlStore on top of the sqlite_exec/sqlite_query commands.
 *
 * Transactions run as SQLite savepoints (FIFO in this adapter):
 * - begin  = sqlite_savepoint_begin("sp" + 8 random hex chars)
 * - commit = sqlite_savepoint_release(name)
 * - rollback = sqlite_savepoint_rollback(name) + sqlite_savepoint_release(name)
 *
 * Semantics (Ruling 1 in the phase-3b ledger): the desktop adapter uses plain
 * FIFO without nesting, because the core never calls transaction() recursively
 * (verified in phase 3a) and AsyncLocalStorage is not available in the
 * WebView. transaction() waits for the running chain. A nested call is only
 * supported while the outer fn is still executing synchronously (the common
 * programming error): it fails immediately with
 * "nested transaction not supported in desktop adapter" instead of deadlocking.
 * A transaction() call made from within fn *after* an await cannot be detected
 * without an async context API; it joins the FIFO queue and deadlocks the
 * outer transaction (documented limitation, unreachable in the core). An fn
 * that never settles blocks all later transactions, like in the other
 * adapters.
 */
export function invokeSqlStore(invoke: InvokeFn): SqlStore {
  // FIFO chain: each transaction waits for the previous one to finish.
  let tail: Promise<void> = Promise.resolve();
  // True only while a transaction's fn is being invoked synchronously.
  let withinSyncFn = false;

  async function runSavepoint<T>(fn: () => Promise<T>): Promise<T> {
    // randomUUID is 8-4-4-4-12; the first segment is 8 hex chars (no dash).
    const name = 'sp' + crypto.randomUUID().slice(0, 8);
    await invoke('sqlite_savepoint_begin', { name });
    let inner: Promise<T>;
    try {
      withinSyncFn = true;
      inner = fn(); // synchronous nesting is detected here
    } finally {
      withinSyncFn = false;
    }
    try {
      const result = await inner;
      await invoke('sqlite_savepoint_release', { name });
      return result;
    } catch (err) {
      // Separate blocks: a failed rollback must not skip the release, nor
      // mask the original error.
      try {
        await invoke('sqlite_savepoint_rollback', { name });
      } catch {
        // ignored on purpose
      }
      try {
        await invoke('sqlite_savepoint_release', { name });
      } catch {
        // ignored on purpose
      }
      throw err;
    }
  }

  return {
    async exec(sql, params = []) {
      const res = await invoke<ExecResultDto>('sqlite_exec', {
        sql,
        params: params.map(toDtoValue),
      });
      // The fallback guards against tooling introducing camelCase responses.
      return { changes: res.changes, lastInsertRowid: res.last_insert_rowid ?? res.lastInsertRowid ?? 0 };
    },
    async query<T = Record<string, SqlValue>>(sql: string, params: SqlValue[] = []) {
      const rows = await invoke<RowDto[]>('sqlite_query', {
        sql,
        params: params.map(toDtoValue),
      });
      return rows.map((row) => fromDtoRow(row) as T);
    },
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      if (withinSyncFn) {
        throw new Error('nested transaction not supported in desktop adapter');
      }
      const prev = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => (release = resolve));
      try {
        await prev;
        return await runSavepoint(fn);
      } finally {
        release();
      }
    },
  };
}

// ---- Secret store ----

export function invokeSecretStore(invoke: InvokeFn): SecretStore {
  return {
    async get(key) {
      const value = await invoke<string | null>('secret_get', { key });
      return value ?? null;
    },
    async set(key, value) {
      await invoke('secret_set', { key, value });
    },
    async delete(key) {
      await invoke('secret_delete', { key });
    },
  };
}

// ---- HTTP client ----

interface HttpRespDto {
  status: number;
  headers: [string, string][];
  body_b64: string;
}

/**
 * HttpClient on top of the http_request command. Bodies travel as base64
 * (strings are UTF-8 encoded first). The Rust side maps transport failures to
 * an Err(String) with a "network:" prefix; any other Err should not occur, but
 * is also mapped to NetworkError with the original text, because per the core
 * contract HttpClient only ever throws transport errors (status >= 400 is
 * turned into ApiError by ServerApi, not here). Header names arrive
 * lower-cased from Rust and are lower-cased again here; duplicate names
 * collapse, last wins (like in the fetch adapter).
 */
export function invokeHttpClient(invoke: InvokeFn): HttpClient {
  return {
    async request(req: HttpRequest): Promise<HttpResponse> {
      let bodyB64: string | null = null;
      if (req.body !== undefined) {
        const bytes =
          typeof req.body === 'string' ? new TextEncoder().encode(req.body) : req.body;
        bodyB64 = bytesToBase64(bytes);
      }
      try {
        const res = await invoke<HttpRespDto>('http_request', {
          req: {
            method: req.method,
            url: req.url,
            headers: Object.entries(req.headers ?? {}),
            body_b64: bodyB64,
            // timeout_ms left out: the Rust side applies its default (20 s).
          },
        });
        const headers: Record<string, string> = {};
        for (const [name, value] of res.headers) {
          headers[name.toLowerCase()] = value;
        }
        return { status: res.status, headers, body: base64ToBytes(res.body_b64) };
      } catch (err) {
        const message =
          typeof err === 'string'
            ? err
            : err instanceof Error
              ? err.message
              : String(err);
        throw new NetworkError(message);
      }
    },
  };
}

// ---- Backup export/restore ----

// Rust BackupInfo field names (serde emits snake_case).
export interface BackupInfoDto {
  format: string | null;
  entries: number;
  attachments: number;
}

// Rust RestoreOutcome field names (serde emits snake_case).
export interface RestoreOutcomeDto {
  pre_backup_path: string | null;
  pre_backup_passphrase: string | null;
}

/**
 * backup_info command: opens the backup file and reports format marker plus
 * entry/attachment counts. The returned invoke takes the passphrase and the
 * source path; a wrong passphrase or an unknown format comes back as a
 * rejected promise with a curated error text.
 */
export function backupInfo(i: InvokeFn): {
  invoke: (passphrase: string, sourcePath: string) => Promise<BackupInfoDto>;
} {
  return {
    async invoke(passphrase: string, sourcePath: string) {
      return i<BackupInfoDto>('backup_info', { passphrase, sourcePath });
    },
  };
}

/** "Save as" dialog for the backup file; null = the dialog was cancelled. */
export const backupPickSaveTarget = (i: InvokeFn, filename: string): Promise<string | null> =>
  i<string | null>('backup_pick_save_target', { filename });

/** File picker for the backup to restore; null = the dialog was cancelled. */
export const backupPickSource = (i: InvokeFn): Promise<string | null> =>
  i<string | null>('backup_pick_source', {});

/** Writes the backup to targetPath; resolves with the written path. */
export const backupExport = (
  i: InvokeFn,
  args: { passphrase: string; targetPath: string },
): Promise<string> =>
  i<string>('backup_export', {
    passphrase: args.passphrase,
    targetPath: args.targetPath,
  });

/**
 * Restores a backup onto the vault. With preBackup the current vault is first
 * exported as `livault-backup-vorher-*.db` (path and one-time passphrase in
 * the outcome; null fields = no pre-backup was possible).
 */
export const backupRestore = (
  i: InvokeFn,
  args: { passphrase: string; sourcePath: string; preBackup: boolean },
): Promise<RestoreOutcomeDto> =>
  i<RestoreOutcomeDto>('backup_restore', {
    passphrase: args.passphrase,
    sourcePath: args.sourcePath,
    preBackup: args.preBackup,
  });


// ---- App lock ----

export interface LockState {
  enabled: boolean;
  /** Not unlocked since the start: no secret and no entry can be read. */
  locked: boolean;
  biometric: 'unavailable' | 'none_enrolled' | 'off' | 'on';
}

export type LockCode =
  | 'wrong_password' | 'wait' | 'damaged' | 'too_short' | 'failed'
  // Fingerprint only.
  | 'cancelled' | 'invalidated' | 'finger_lockout';

export class LockFailure extends Error {
  readonly code: LockCode;
  /** Waiting time before the next attempt. */
  readonly seconds: number;
  constructor(code: LockCode, seconds = 0, detail = '') {
    super(detail || code);
    this.name = 'LockFailure';
    this.code = code;
    this.seconds = seconds;
  }
}

const LOCK_CODES: readonly LockCode[] = [
  'wrong_password', 'wait', 'damaged', 'too_short', 'failed', 'cancelled', 'invalidated', 'finger_lockout',
];

function toLockFailure(e: unknown): LockFailure {
  const raw = (typeof e === 'object' && e !== null ? e : {}) as { code?: unknown; seconds?: unknown; detail?: unknown };
  const code = LOCK_CODES.find((c) => c === raw.code);
  if (!code) return new LockFailure('failed', 0, e instanceof Error ? e.message : String(e));
  return new LockFailure(code, Number(raw.seconds ?? 0), typeof raw.detail === 'string' ? raw.detail : '');
}

export interface LockApi {
  state(): Promise<LockState>;
  enable(password: string): Promise<void>;
  disable(password: string): Promise<void>;
  /** Also checks the password while the app is only covered by the lock screen. */
  unlock(password: string): Promise<void>;
  change(oldPassword: string, newPassword: string): Promise<void>;
  /** Deletes everything on this device. */
  reset(): Promise<void>;
  /** Asks for the finger as well. */
  biometricEnable(password: string): Promise<void>;
  biometricDisable(): Promise<void>;
  unlockBiometric(): Promise<void>;
}

/** Every rejection is a LockFailure. */
export function invokeLock(i: InvokeFn): LockApi {
  const call = async <T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> => {
    try {
      return await i<T>(cmd, args);
    } catch (e) {
      throw toLockFailure(e);
    }
  };
  return {
    state: () => call('lock_state'),
    enable: (password) => call('lock_enable', { password }),
    disable: (password) => call('lock_disable', { password }),
    unlock: (password) => call('lock_unlock', { password }),
    change: (oldPassword, newPassword) => call('lock_change', { old: oldPassword, new: newPassword }),
    reset: () => call('lock_reset'),
    biometricEnable: (password) => call('lock_biometric_enable', { password }),
    biometricDisable: () => call('lock_biometric_disable'),
    unlockBiometric: () => call('lock_unlock_biometric'),
  };
}
