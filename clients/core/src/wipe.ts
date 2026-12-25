import type { ServerApi } from './api.js';
import { ApiError } from './http.js';
import type { SqlStore } from './store.js';
import {
  compact, CONNECTION_KEYS, connectionId, getState, removeServerData, setState, TOKEN_KEY, type ConnectDeps,
} from './connect.js';

/** Why the server wants its data gone from this device. */
export type WipeReason = 'device_removed' | 'user_deleted' | 'device_expired';
/** Why server data was deleted without the user asking for it. */
export type WipeNotice = WipeReason | 'offline_expired';

const REASONS: readonly WipeNotice[] = ['device_removed', 'user_deleted', 'device_expired', 'offline_expired'];
export const WIPE_NOTICE_KEY = 'wipe_notice';

/** Only this exact answer is an order to delete. Anything else must never empty a device. */
export function wipeReasonOf(err: unknown): WipeReason | undefined {
  if (!(err instanceof ApiError) || err.status !== 410 || err.code !== 'device_wipe') return undefined;
  return err.reason === 'user_deleted' || err.reason === 'device_expired' ? err.reason : 'device_removed';
}

/**
 * Carries out the order `api` received. False if the device is connected anew by now:
 * the order was for the old connection only. Entries that never were on a server stay.
 */
export async function wipeServerData(deps: ConnectDeps, api: ServerApi, reason: WipeReason): Promise<boolean> {
  // Everything at once: after an interruption the order simply arrives again.
  const wiped = await deps.store.transaction(async () => {
    if ((await connectionId(deps.store)) !== api.connection) return false;
    await removeServerData(deps.store);
    for (const key of CONNECTION_KEYS) await deps.store.exec('DELETE FROM sync_state WHERE key = ?', [key]);
    await setState(deps.store, WIPE_NOTICE_KEY, reason);
    return true;
  });
  if (!wiped) return false;
  // A failure here must not hide the deletion: without a server address the token is useless.
  try {
    if (api.usesToken(await deps.secrets.get(TOKEN_KEY))) await deps.secrets.delete(TOKEN_KEY);
  } catch {
    // the keyring is not available; the server refuses this token anyway
  }
  await compact(deps.store);
  await api.wipeDone().catch(() => {});
  return true;
}

/** Stays until the user has confirmed it, also across restarts. */
export async function getWipeNotice(store: SqlStore): Promise<WipeNotice | null> {
  const value = await getState(store, WIPE_NOTICE_KEY);
  return REASONS.find((r) => r === value) ?? null;
}

export async function clearWipeNotice(store: SqlStore): Promise<void> {
  await store.exec('DELETE FROM sync_state WHERE key = ?', [WIPE_NOTICE_KEY]);
}
