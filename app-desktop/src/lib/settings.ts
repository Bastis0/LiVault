// App settings kept in the local database (table sync_state, which survives
// disconnecting from the server, unlike the connection keys).
import type { SqlStore } from '../../../clients/core/src/store';
import { HIDDEN_EXPIRY_KEY } from '../../../clients/core/src/connect';
import { parseHidden } from '../../../app/src/shared/expiry';
import { DEFAULT_DESIGN, isDesign, type Design } from '../../../app/src/shared/design';
import { DEFAULT_LOCK_AFTER, LOCK_CHOICES, type LockAfter } from './lockTimer';

/**
 * Minutes between automatic syncs after the start; -1 = no periodic sync. The sync at start
 * is fixed (it only happens when a server is configured) and independent of this value.
 */
export type AutoSyncMinutes = number;

export const AUTO_SYNC_OFF = -1;
export const DEFAULT_AUTO_SYNC = 15;
export const MIN_AUTO_SYNC = 1;
export const MAX_AUTO_SYNC = 1440; // one day

/** Preset choices; any other valid number counts as manual input. */
export const AUTO_SYNC_PRESETS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 15, label: 'Alle 15 Minuten' },
  { value: 60, label: 'Jede Stunde' },
  { value: 240, label: 'Alle 4 Stunden' },
];

const KEY = 'auto_sync_minutes';

export function isValidAutoSync(n: number): boolean {
  return n === AUTO_SYNC_OFF || (Number.isInteger(n) && n >= MIN_AUTO_SYNC && n <= MAX_AUTO_SYNC);
}

function parse(value: string | null): AutoSyncMinutes {
  const n = value === null ? NaN : Number(value);
  // 0 was "only at start" in an earlier version: that is what "off" means now.
  if (n === 0) return AUTO_SYNC_OFF;
  return isValidAutoSync(n) ? n : DEFAULT_AUTO_SYNC;
}

export async function getAutoSyncMinutes(store: SqlStore): Promise<AutoSyncMinutes> {
  const rows = await store.query<{ value: string | null }>('SELECT value FROM sync_state WHERE key = ?', [KEY]);
  return parse(rows[0]?.value ?? null);
}

export async function setAutoSyncMinutes(store: SqlStore, minutes: AutoSyncMinutes): Promise<void> {
  if (!isValidAutoSync(minutes)) throw new Error('Ungültiger Sync-Rhythmus');
  await store.exec(
    'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [KEY, String(minutes)],
  );
}

/**
 * Standalone mode: no server URL is stored (the key is missing or empty). The
 * backup section and its stale-backup reminder only apply to this mode.
 */
export async function getStandalone(store: SqlStore): Promise<boolean> {
  const rows = await store.query<{ value: string | null }>(
    'SELECT value FROM sync_state WHERE key = ?',
    ['server_url'],
  );
  const url = rows[0]?.value;
  return url === null || url === undefined || url.trim() === '';
}

const LAST_BACKUP_KEY = 'last_backup_at';

/** RFC3339 timestamp of the last successful backup export; null = never. */
export async function getLastBackupAt(store: SqlStore): Promise<string | null> {
  const rows = await store.query<{ value: string | null }>(
    'SELECT value FROM sync_state WHERE key = ?',
    [LAST_BACKUP_KEY],
  );
  const value = rows[0]?.value;
  return value === null || value === undefined || value === '' ? null : value;
}

/** Full days since an RFC3339 timestamp (floored); null when unparseable or in the future. */
export function daysSince(iso: string, now: Date = new Date()): number | null {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return null;
  const days = Math.floor((now.getTime() - time) / 86_400_000);
  return days < 0 ? null : days;
}

/** `YYYYMMDD` (UTC) for the suggested backup file name, matching the Rust side. */
export function backupDateStamp(now: Date = new Date()): string {
  return (
    String(now.getUTCFullYear()) +
    String(now.getUTCMonth() + 1).padStart(2, '0') +
    String(now.getUTCDate()).padStart(2, '0')
  );
}

const DESIGN_KEY = 'design';

/** Design of this device; independent of the choice in the web app. */
export async function getDesign(store: SqlStore): Promise<Design> {
  const rows = await store.query<{ value: string | null }>('SELECT value FROM sync_state WHERE key = ?', [DESIGN_KEY]);
  const value = rows[0]?.value;
  return isDesign(value) ? value : DEFAULT_DESIGN;
}

export async function setDesign(store: SqlStore, design: Design): Promise<void> {
  await store.exec(
    'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [DESIGN_KEY, design],
  );
}

export interface EntryOrigins {
  /** Only ever on this device; these are backed up. */
  own: number;
  /** Came from or went to a server; never part of a backup. */
  server: number;
}

/** Same rule as OWN_LICENSE in backup.rs, which enforces it. */
export async function countEntryOrigins(store: SqlStore): Promise<EntryOrigins> {
  const rows = await store.query<{ own: number | null; total: number }>(
    `SELECT SUM(server_id IS NULL AND base_revision = 0) AS own, COUNT(*) AS total
     FROM licenses WHERE deleted = 0`,
  );
  const own = Number(rows[0]?.own ?? 0);
  return { own, server: Number(rows[0]?.total ?? 0) - own };
}

const LOCK_AFTER_KEY = 'lock_after_minutes';

/** When the app lock closes the running app; only used while the lock is on. */
export async function getLockAfter(store: SqlStore): Promise<LockAfter> {
  const rows = await store.query<{ value: string | null }>('SELECT value FROM sync_state WHERE key = ?', [LOCK_AFTER_KEY]);
  return LOCK_CHOICES.find((c) => String(c) === rows[0]?.value) ?? DEFAULT_LOCK_AFTER;
}

export async function setLockAfter(store: SqlStore, after: LockAfter): Promise<void> {
  await store.exec(
    'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [LOCK_AFTER_KEY, String(after)],
  );
}

const LOCK_OFFERED_KEY = 'lock_offered';

/** The app lock was offered after a first connection; asked only once per device. */
export async function getLockOffered(store: SqlStore): Promise<boolean> {
  const rows = await store.query<{ value: string | null }>('SELECT value FROM sync_state WHERE key = ?', [LOCK_OFFERED_KEY]);
  return rows[0]?.value === '1';
}

export async function setLockOffered(store: SqlStore): Promise<void> {
  await store.exec(
    "INSERT INTO sync_state (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [LOCK_OFFERED_KEY],
  );
}

/** Never part of a backup: it names entries of the server. removeServerData deletes it. */
export async function getHiddenExpiry(store: SqlStore): Promise<string[]> {
  const rows = await store.query<{ value: string | null }>('SELECT value FROM sync_state WHERE key = ?', [HIDDEN_EXPIRY_KEY]);
  return parseHidden(rows[0]?.value ?? null);
}

export async function setHiddenExpiry(store: SqlStore, keys: string[]): Promise<void> {
  await store.exec(
    'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [HIDDEN_EXPIRY_KEY, JSON.stringify(keys)],
  );
}

const SHOWN_DESIGN_KEY = 'livault_design';

/** Copy of the design outside the database, for the lock screen before it can be opened. */
export function getShownDesign(): Design {
  const value = localStorage.getItem(SHOWN_DESIGN_KEY);
  return isDesign(value) ? value : DEFAULT_DESIGN;
}

export function rememberShownDesign(design: Design): void {
  localStorage.setItem(SHOWN_DESIGN_KEY, design);
}
