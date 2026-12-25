import { ServerApi } from './api.js';
import type { HttpClient } from './http.js';
import type { SecretStore } from './secrets.js';
import type { SqlStore } from './store.js';
import { ADDED_FIELDS } from './types.js';

export interface ConnectDeps {
  store: SqlStore;
  secrets: SecretStore;
  http: HttpClient;
}

export interface SyncStatus {
  connected: boolean;
  serverUrl: string | null;
  dirtyLicenses: number;
  dirtyAttachments: number;
  pendingConflicts: number;
  /** Entries with values the server cannot store yet because it is older than this app. */
  fieldsWaiting: number;
  lastSyncAt: string | null;
}

export const TOKEN_KEY = 'device_token';
export const CONNECTION_ID_KEY = 'connection_id';
/** Last answer of the server to a pull, and its limit for the time without one (offline.ts). */
export const LAST_CONTACT_KEY = 'last_contact_at';
export const OFFLINE_DAYS_KEY = 'offline_wipe_days';
/** Latest time seen since the last contact, so turning the clock back does not help. */
export const LATEST_TIME_KEY = 'offline_latest_time';
/** License fields the server knows (JSON), from its last answer to a pull. */
export const SERVER_FIELDS_KEY = 'license_fields';
/** Set when columns were added to existing entries: their values still have to be loaded. */
export const FIELDS_BACKFILL_KEY = 'fields_backfill';
/** Entries (id and date) whose expiry notice was hidden on this device. */
export const HIDDEN_EXPIRY_KEY = 'expiry_notice_hidden';
export const CONNECTION_KEYS = [
  'server_url', 'device_id', 'user_id', CONNECTION_ID_KEY, 'cursor', 'last_sync_at', LAST_CONTACT_KEY, OFFLINE_DAYS_KEY, LATEST_TIME_KEY,
  SERVER_FIELDS_KEY, FIELDS_BACKFILL_KEY,
] as const;

/** Was on a server at some point. The opposite of OWN_LICENSE in app-desktop/src-tauri/src/backup.rs. */
const SERVER_LICENSE = '(server_id IS NOT NULL OR base_revision > 0)';

export interface ServerDataCount {
  entries: number;
  /** Entries with changes or attachments the server does not have yet. */
  unsynced: number;
}

/** The new connection would remove entries of the previous server, and nobody agreed to that. */
export class RemovalDeclinedError extends Error {
  constructor() {
    super('Verbindung abgebrochen. Auf diesem Gerät wurde nichts geändert.');
    this.name = 'RemovalDeclinedError';
  }
}

/** Identifies the current connection; changes with every connect and disconnect. */
export async function connectionId(store: SqlStore): Promise<string> {
  const rows = await store.query<{ key: string; value: string | null }>(
    'SELECT key, value FROM sync_state WHERE key IN (?, ?) ORDER BY key', ['server_url', CONNECTION_ID_KEY]);
  return JSON.stringify(rows.map((r) => [r.key, r.value]));
}

export async function countServerData(store: SqlStore): Promise<ServerDataCount> {
  const rows = await store.query<{ entries: number | null; unsynced: number | null }>(
    `SELECT SUM(deleted = 0) AS entries,
            SUM(dirty = 1 OR EXISTS (
              SELECT 1 FROM attachments a WHERE a.license_uuid = licenses.uuid
                AND (a.dirty = 1 OR (a.content IS NOT NULL AND a.content_synced = 0 AND a.deleted = 0)))) AS unsynced
     FROM licenses WHERE ${SERVER_LICENSE}`,
  );
  return { entries: Number(rows[0]?.entries ?? 0), unsynced: Number(rows[0]?.unsynced ?? 0) };
}

/** Call inside a transaction. Leaves only entries that never were on a server. */
export async function removeServerData(store: SqlStore): Promise<void> {
  await store.exec(`DELETE FROM licenses WHERE ${SERVER_LICENSE}`);
  // Everything that belonged to them, and what has no entry at all.
  await store.exec(
    `DELETE FROM attachments WHERE base_revision > 0
       OR license_uuid IS NULL OR license_uuid NOT IN (SELECT uuid FROM licenses)`);
  await store.exec('DELETE FROM conflicts WHERE license_uuid NOT IN (SELECT uuid FROM licenses)');
  await store.exec('DELETE FROM sync_state WHERE key = ?', [HIDDEN_EXPIRY_KEY]);
}

/** Gives the space back. Not essential: the freed pages stay encrypted. */
export async function compact(store: SqlStore): Promise<void> {
  await store.exec('VACUUM').catch(() => {});
}

function normalizeServerUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('Invalid server URL');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !url.hostname || url.username || url.password || url.search || url.hash
  ) {
    throw new Error('Invalid server URL');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export async function getState(store: SqlStore, key: string): Promise<string | null> {
  const rows = await store.query<{ value: string | null }>('SELECT value FROM sync_state WHERE key = ?', [key]);
  return rows[0]?.value ?? null;
}

export async function setState(store: SqlStore, key: string, value: string): Promise<void> {
  await store.exec(
    'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, value],
  );
}

const SIGN_OFF_WAIT_MS = 5000;

/**
 * Best effort: the local side is already done, and without network the device simply
 * stays in the server's list until somebody removes it there.
 */
async function signOff(api: ServerApi | null, deviceId: number | null): Promise<void> {
  if (!api || !deviceId) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<void>((resolve) => { timer = setTimeout(resolve, SIGN_OFF_WAIT_MS); });
  await Promise.race([api.signOff(deviceId).catch(() => {}), wait]);
  clearTimeout(timer);
}

/** The stored connection, for signing it off after it was replaced or removed. */
async function storedDevice(deps: ConnectDeps): Promise<() => Promise<void>> {
  const api = await loadServerApi(deps).catch(() => null);
  const deviceId = Number(await getState(deps.store, 'device_id'));
  return () => signOff(api, deviceId);
}

export async function connectToServer(
  deps: ConnectDeps,
  input: {
    serverUrl: string;
    username: string;
    password: string;
    totp?: string;
    deviceName: string;
    platform: string;
    /**
     * Asked when entries of another server or account are on this device. They are
     * removed then: a client must not carry them from one server to the next.
     */
    confirmRemoval?: (data: ServerDataCount) => Promise<boolean>;
  },
): Promise<{ userId: number; deviceId: number }> {
  const serverUrl = normalizeServerUrl(input.serverUrl);
  const api = new ServerApi(deps.http, serverUrl);
  const registration = await api.registerDevice({
    username: input.username,
    password: input.password,
    ...(input.totp === undefined ? {} : { totp: input.totp }),
    name: input.deviceName,
    platform: input.platform,
  });

  const signOffPrevious = await storedDevice(deps);
  // The registration is of no use if this device does not take it.
  const signOffNew = () => signOff(new ServerApi(deps.http, serverUrl, registration.token), registration.deviceId);

  const sameAccount =
    (await getState(deps.store, 'server_url')) === serverUrl &&
    (await getState(deps.store, 'user_id')) === String(registration.userId);
  if (!sameAccount) {
    const data = await countServerData(deps.store);
    if (data.entries + data.unsynced > 0 && !(await input.confirmRemoval?.(data))) {
      await signOffNew();
      throw new RemovalDeclinedError();
    }
  }

  const previousToken = await deps.secrets.get(TOKEN_KEY);
  try {
    await deps.secrets.set(TOKEN_KEY, registration.token);
    await deps.store.transaction(async () => {
      if (!sameAccount) {
        await removeServerData(deps.store);
        for (const key of CONNECTION_KEYS) await deps.store.exec('DELETE FROM sync_state WHERE key = ?', [key]);
      }
      await setState(deps.store, CONNECTION_ID_KEY, crypto.randomUUID());
      await setState(deps.store, 'server_url', serverUrl);
      await setState(deps.store, 'device_id', String(registration.deviceId));
      await setState(deps.store, 'user_id', String(registration.userId));
    });
  } catch (err) {
    try {
      if (previousToken === null) await deps.secrets.delete(TOKEN_KEY);
      else await deps.secrets.set(TOKEN_KEY, previousToken);
    } catch {
      // Preserve the original failure; the token is never persisted in SQL.
    }
    await signOffNew();
    throw err;
  }

  await signOffPrevious();
  if (!sameAccount) await compact(deps.store);
  return { userId: registration.userId, deviceId: registration.deviceId };
}

/** Back to standalone. Everything that came from or went to the server leaves this device. */
export async function disconnect(deps: ConnectDeps): Promise<void> {
  const signOffPrevious = await storedDevice(deps);
  const previousToken = await deps.secrets.get(TOKEN_KEY);
  await deps.secrets.delete(TOKEN_KEY);
  try {
    await deps.store.transaction(async () => {
      await removeServerData(deps.store);
      for (const key of CONNECTION_KEYS) {
        await deps.store.exec('DELETE FROM sync_state WHERE key = ?', [key]);
      }
    });
  } catch (err) {
    if (previousToken !== null) {
      try {
        await deps.secrets.set(TOKEN_KEY, previousToken);
      } catch {
        // Preserve the original failure; the token is never persisted in SQL.
      }
    }
    throw err;
  }
  await compact(deps.store);
  await signOffPrevious();
}

export async function loadServerApi(deps: ConnectDeps): Promise<ServerApi | null> {
  // Read first: if the connection changes meanwhile, the sync refuses this object.
  const connection = await connectionId(deps.store);
  const [serverUrl, token] = await Promise.all([
    getState(deps.store, 'server_url'),
    deps.secrets.get(TOKEN_KEY),
  ]);
  if (!serverUrl || !token) return null;
  return new ServerApi(deps.http, normalizeServerUrl(serverUrl), token, connection);
}

/** SQL condition: an entry known to the server with a value in one of these fields. */
export function hasValueIn(fields: readonly string[]): string {
  return `base_revision > 0 AND deleted = 0 AND (${fields.map((f) => `COALESCE(${f}, '') <> ''`).join(' OR ')})`;
}

async function countFieldsWaiting(store: SqlStore): Promise<number> {
  const stored = await getState(store, SERVER_FIELDS_KEY);
  if (!stored) return 0;
  const known: string[] = JSON.parse(stored);
  const unknown = ADDED_FIELDS.filter((f) => !known.includes(f));
  if (unknown.length === 0) return 0;
  const rows = await store.query<{ count: number }>(`SELECT COUNT(*) AS count FROM licenses WHERE ${hasValueIn(unknown)}`);
  return Number(rows[0]?.count ?? 0);
}

export async function getSyncStatus(store: SqlStore): Promise<SyncStatus> {
  const [serverUrl, lastSyncAt, licenses, attachments, conflicts, fieldsWaiting] = await Promise.all([
    getState(store, 'server_url'),
    getState(store, 'last_sync_at'),
    store.query<{ count: number }>('SELECT COUNT(*) AS count FROM licenses WHERE dirty = 1'),
    store.query<{ count: number }>('SELECT COUNT(*) AS count FROM attachments WHERE dirty = 1'),
    store.query<{ count: number }>('SELECT COUNT(*) AS count FROM conflicts'),
    countFieldsWaiting(store),
  ]);

  return {
    connected: serverUrl !== null,
    serverUrl,
    dirtyLicenses: licenses[0]?.count ?? 0,
    dirtyAttachments: attachments[0]?.count ?? 0,
    pendingConflicts: conflicts[0]?.count ?? 0,
    fieldsWaiting,
    lastSyncAt,
  };
}
