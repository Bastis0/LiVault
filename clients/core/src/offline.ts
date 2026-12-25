// Deletes the server data after too many days without contact. The administrator sets the
// number of days, every pull brings it along. Counted by the clock of this device: turning it
// back only helps while the app has not run since.
import type { SqlStore } from './store.js';
import { compact, CONNECTION_ID_KEY, getState, LAST_CONTACT_KEY, LATEST_TIME_KEY, OFFLINE_DAYS_KEY, removeServerData, setState } from './connect.js';
import { WIPE_NOTICE_KEY } from './wipe.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** When the server data has to go unless there is contact before; null: never. */
export async function offlineDeadline(store: SqlStore): Promise<Date | null> {
  const days = Number(await getState(store, OFFLINE_DAYS_KEY));
  const last = Date.parse((await getState(store, LAST_CONTACT_KEY)) ?? '');
  return Number.isInteger(days) && days > 0 && !Number.isNaN(last) ? new Date(last + days * DAY_MS) : null;
}

export async function isOfflineExpired(store: SqlStore, now = new Date()): Promise<boolean> {
  const deadline = await offlineDeadline(store);
  if (deadline === null) return false;
  const latest = Date.parse((await getState(store, LATEST_TIME_KEY)) ?? '');
  if (latest >= now.getTime()) return latest > deadline.getTime();
  await setState(store, LATEST_TIME_KEY, now.toISOString());
  return now > deadline;
}

/** The connection stays, so the next sync loads everything again. Returns whether it deleted. */
export async function wipeExpiredData(store: SqlStore, now = new Date()): Promise<boolean> {
  const wiped = await store.transaction(async () => {
    if (!(await isOfflineExpired(store, now))) return false;
    await removeServerData(store);
    for (const key of ['cursor', 'last_sync_at', LAST_CONTACT_KEY, LATEST_TIME_KEY]) await store.exec('DELETE FROM sync_state WHERE key = ?', [key]);
    // A sync that is still running belongs to the old id and cannot write any more.
    await setState(store, CONNECTION_ID_KEY, crypto.randomUUID());
    await setState(store, WIPE_NOTICE_KEY, 'offline_expired');
    return true;
  });
  if (wiped) await compact(store);
  return wiped;
}
