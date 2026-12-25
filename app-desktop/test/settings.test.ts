// Auto-sync setting: default, round trip, legacy values and validation.
import { describe, expect, it } from 'vitest';
import { openMemoryStore } from '../../clients/core/test/helpers/nodeStore';
import { migrate } from '../../clients/core/src/schema';
import {
  AUTO_SYNC_OFF,
  DEFAULT_AUTO_SYNC,
  countEntryOrigins,
  getAutoSyncMinutes,
  getDesign,
  getHiddenExpiry,
  isValidAutoSync,
  setAutoSyncMinutes,
  setDesign,
  setHiddenExpiry,
} from '../src/lib/settings';

async function fresh() {
  const store = openMemoryStore();
  await migrate(store);
  return store;
}

describe('auto sync setting', () => {
  it('defaults to 15 minutes', async () => {
    expect(await getAutoSyncMinutes(await fresh())).toBe(DEFAULT_AUTO_SYNC);
    expect(DEFAULT_AUTO_SYNC).toBe(15);
  });

  it('stores presets, manual values and off', async () => {
    const store = await fresh();
    for (const m of [15, 60, 240, 7, 1440, AUTO_SYNC_OFF]) {
      await setAutoSyncMinutes(store, m);
      expect(await getAutoSyncMinutes(store)).toBe(m);
    }
  });

  it('rejects invalid values', async () => {
    const store = await fresh();
    for (const m of [0, -2, 1.5, 1441, NaN]) {
      expect(isValidAutoSync(m)).toBe(false);
      await expect(setAutoSyncMinutes(store, m)).rejects.toThrow();
    }
  });

  it('maps the old "only at start" (0) to off and ignores garbage', async () => {
    const store = await fresh();
    await store.exec("INSERT INTO sync_state (key, value) VALUES ('auto_sync_minutes', '0')");
    expect(await getAutoSyncMinutes(store)).toBe(AUTO_SYNC_OFF);
    await store.exec("UPDATE sync_state SET value = 'abc' WHERE key = 'auto_sync_minutes'");
    expect(await getAutoSyncMinutes(store)).toBe(DEFAULT_AUTO_SYNC);
  });
});

it('design: default, round trip and unknown values', async () => {
  const store = await fresh();
  expect(await getDesign(store)).toBe('classic');
  await setDesign(store, 'timeline');
  expect(await getDesign(store)).toBe('timeline');
  await store.exec("UPDATE sync_state SET value = 'neon' WHERE key = 'design'");
  expect(await getDesign(store)).toBe('classic');
});

it('hidden expiry notice: nothing by default, round trip', async () => {
  const store = await fresh();
  expect(await getHiddenExpiry(store)).toEqual([]);
  await setHiddenExpiry(store, ['a|1|30']);
  await setHiddenExpiry(store, ['b|2|7']);
  expect(await getHiddenExpiry(store)).toEqual(['b|2|7']);
});

describe('origin of entries', () => {
  it('counts own and server entries apart', async () => {
    const store = await fresh();
    expect(await countEntryOrigins(store)).toEqual({ own: 0, server: 0 });
    await store.exec(`INSERT INTO licenses (uuid, server_id, base_revision, deleted) VALUES
      ('own', NULL, 0, 0), ('pulled', 4, 2, 0), ('pushed', NULL, 1, 0), ('gone', 5, 2, 1)`);
    expect(await countEntryOrigins(store)).toEqual({ own: 1, server: 2 });
  });
});
