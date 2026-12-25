import { describe, expect, it } from 'vitest';
import { openMemoryStore } from './helpers/nodeStore.js';
import { LocalRepository } from '../src/repository.js';
import { LOCAL_CHANGE_COUNT_KEY, migrate } from '../src/schema.js';
import { ADDED_FIELDS } from '../src/types.js';

async function setup() {
  const store = openMemoryStore();
  await migrate(store);
  const count = async () => Number((await store.query<{ value: string }>(
    'SELECT value FROM sync_state WHERE key = ?', [LOCAL_CHANGE_COUNT_KEY]))[0]?.value ?? 0);
  let last = 0;
  /** True when the counter moved since the last call. */
  const moved = async () => {
    const now = await count();
    const result = now > last;
    last = now;
    return result;
  };
  return { store, repo: new LocalRepository(store), moved };
}

describe('update of an older database', () => {
  it('adds the columns once, keeps the rows and marks them for loading', async () => {
    const { store, repo } = await setup();
    const { uuid } = await repo.createLicense({ description: 'alt', notes: 'bleibt' });
    const flag = () => store.query("SELECT value FROM sync_state WHERE key = 'fields_backfill'");
    expect(await flag()).toEqual([]);
    for (const f of ADDED_FIELDS) await store.exec(`ALTER TABLE licenses DROP COLUMN ${f}`);
    await store.exec('UPDATE schema_version SET version = 1');
    await migrate(store);
    expect(await flag()).toHaveLength(1);
    expect(await store.query('SELECT version FROM schema_version')).toEqual([{ version: 2 }]);
    await repo.updateLicense(uuid, { vendor: 'V', price_cents: 5 });
    await migrate(store);
    expect(await repo.getLicense(uuid)).toMatchObject({ notes: 'bleibt', vendor: 'V', price_cents: 5 });
  });

  it('searches the new fields too', async () => {
    const { repo } = await setup();
    await repo.createLicense({ description: 'a', vendor: 'Adobe', installed_on: 'Studio-PC', order_number: 'B-77' });
    for (const search of ['adobe', 'studio', 'b-77']) expect(await repo.listLicenses({ search })).toHaveLength(1);
  });
});

describe('change counter for backups', () => {
  it('moves with every change of an own entry or its attachments', async () => {
    const { repo, moved } = await setup();
    const { uuid } = await repo.createLicense({ description: 'eins' });
    expect(await moved()).toBe(true);
    await repo.updateLicense(uuid, { notes: 'neu' });
    expect(await moved()).toBe(true);
    const file = await repo.addAttachment(uuid, { name: 'a.txt', bytes: new Uint8Array([1, 2]) });
    expect(await moved()).toBe(true);
    await repo.removeAttachment(file.uuid);
    expect(await moved()).toBe(true);
    await repo.deleteLicense(uuid);
    expect(await moved()).toBe(true);
  });

  it('ignores server entries, their attachments and settings', async () => {
    const { store, repo, moved } = await setup();
    await store.exec("INSERT INTO licenses (uuid, server_id, base_revision) VALUES ('s1', 5, 2)");
    await store.exec("INSERT INTO licenses (uuid, server_id, base_revision) VALUES ('s2', NULL, 1)");
    await repo.updateLicense('s1', { notes: 'x' });
    await repo.addAttachment('s1', { name: 'a.txt', bytes: new Uint8Array([1]) });
    await repo.deleteLicense('s2');
    await store.exec("INSERT INTO sync_state (key, value) VALUES ('design', 'timeline')");
    expect(await moved()).toBe(false);
  });

  it('keeps counting after a second migration', async () => {
    const { store, repo, moved } = await setup();
    await repo.createLicense({ description: 'eins' });
    await moved();
    await migrate(store);
    expect(await moved()).toBe(false);
    await repo.createLicense({ description: 'zwei' });
    expect(await moved()).toBe(true);
  });
});
