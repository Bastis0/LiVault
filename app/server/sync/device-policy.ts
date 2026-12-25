// Time limits for devices without contact. Both are off (0) until an
// administrator sets them.
//
// - offline_wipe_days: handed to the apps with every pull. An app that could
//   not reach the server for that long deletes the server data on its own.
// - device_expiry_days: the server removes devices it has not heard from.
import { getDb } from '../database.js';
import { getSetting, setSetting } from '../settings.js';
import { ensureDevicesTable, removeDevice } from './devices.js';

export interface DevicePolicy {
  offline_wipe_days: number;
  device_expiry_days: number;
}

export const POLICY_LIMITS: Record<keyof DevicePolicy, number> = { offline_wipe_days: 365, device_expiry_days: 3650 };

// Time of the last expiry run and the earliest start of all periods.
const LAST_RUN = 'device_expiry_last_run';
const COUNT_FROM = 'device_expiry_count_from';
const MAX_GAP_MS = 2 * 24 * 60 * 60 * 1000;

const days = (key: keyof DevicePolicy): number => {
  const value = Number(getSetting(key) ?? 0);
  return Number.isInteger(value) && value > 0 ? value : 0;
};

export const getDevicePolicy = (): DevicePolicy =>
  ({ offline_wipe_days: days('offline_wipe_days'), device_expiry_days: days('device_expiry_days') });

export function setDevicePolicy(policy: DevicePolicy): void {
  getDb().transaction(() => {
    for (const key of Object.keys(POLICY_LIMITS) as (keyof DevicePolicy)[]) setSetting(key, String(policy[key]));
  })();
}

/** All periods start now, e.g. after a restore: the backup holds old contact times. */
export function restartExpiry(now = new Date()): void {
  setSetting(COUNT_FROM, now.toISOString());
  setSetting(LAST_RUN, now.toISOString());
}

/** Removes devices without contact for too long; returns how many. Runs hourly. */
export function expireDevices(now = new Date()): number {
  ensureDevicesTable();
  const lastRun = Date.parse(getSetting(LAST_RUN) ?? '');
  // While the server was off no device could make contact, so that time does not count.
  if (now.getTime() - lastRun > MAX_GAP_MS) restartExpiry(now);
  setSetting(LAST_RUN, now.toISOString());

  const limit = days('device_expiry_days');
  if (limit === 0) return 0;
  const cutoff = new Date(now.getTime() - limit * 24 * 60 * 60 * 1000).toISOString();
  if ((getSetting(COUNT_FROM) ?? '') > cutoff) return 0;
  const expired = getDb().prepare(`
    SELECT id FROM devices WHERE revoked_at IS NULL AND datetime(COALESCE(last_seen_at, created_at)) < datetime(?)
  `).pluck().all(cutoff) as number[];
  expired.forEach(id => removeDevice(id, 'device_expired'));
  return expired.length;
}
