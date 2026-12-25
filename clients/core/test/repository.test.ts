import { describe, it, expect, beforeEach } from 'vitest';
import { openMemoryStore } from './helpers/nodeStore.js';
import { migrate } from '../src/schema.js';
import { LocalRepository } from '../src/repository.js';
import type { SqlStore } from '../src/store.js';

const FIXED = new Date('2026-12-19T10:00:00.000Z');

describe('LocalRepository', () => {
  let store: SqlStore;
  let repo: LocalRepository;

  beforeEach(async () => {
    store = openMemoryStore();
    await migrate(store);
    repo = new LocalRepository(store, { now: () => FIXED });
  });

  it('migrate twice is harmless', async () => {
    await migrate(store);
    await migrate(store);
    const rows = await store.query<{ n: number }>('SELECT COUNT(*) AS n FROM schema_version');
    expect(rows[0].n).toBe(1);
  });

  it('createLicense sets uuid, dirty, base_revision and changed_at', async () => {
    const l = await repo.createLicense({ description: 'Adobe CC', is_archived: 0 });
    expect(l.uuid).toMatch(/^[0-9a-f]{32}$/);
    expect(l.dirty).toBe(1);
    expect(l.base_revision).toBe(0);
    expect(l.deleted).toBe(0);
    expect(l.server_id).toBeNull();
    expect(l.changed_at).toBe(FIXED.toISOString());
    expect(l.description).toBe('Adobe CC');
  });

  it('updateLicense changes fields and rejects unknown keys', async () => {
    const l = await repo.createLicense({ description: 'a' });
    await store.exec('UPDATE licenses SET dirty = 0 WHERE uuid = ?', [l.uuid]);
    const u = await repo.updateLicense(l.uuid, { description: 'b' });
    expect(u.description).toBe('b');
    expect(u.dirty).toBe(1);
    await expect(repo.updateLicense(l.uuid, { foo: 1 } as never)).rejects.toThrow(/foo/);
    await expect(repo.createLicense({ foo: 1 } as never)).rejects.toThrow(/foo/);
  });

  it('deleting a never-synced license removes it with its attachments', async () => {
    const l = await repo.createLicense({ description: 'x' });
    await repo.addAttachment(l.uuid, { name: 'a.txt', bytes: new Uint8Array([1]) });
    await repo.deleteLicense(l.uuid);
    expect(await repo.getLicense(l.uuid)).toBeNull();
    expect((await store.query('SELECT * FROM licenses')).length).toBe(0);
    expect((await store.query('SELECT * FROM attachments')).length).toBe(0);
  });

  it('deleting a synced license leaves a tombstone', async () => {
    const l = await repo.createLicense({ description: 'x' });
    await store.exec('UPDATE licenses SET server_id = 7, base_revision = 2, dirty = 0 WHERE uuid = ?', [l.uuid]);
    await repo.deleteLicense(l.uuid);
    expect(await repo.getLicense(l.uuid)).toBeNull();
    const rows = await store.query<{ deleted: number; dirty: number }>(
      'SELECT deleted, dirty FROM licenses WHERE uuid = ?', [l.uuid]);
    expect(rows).toEqual([{ deleted: 1, dirty: 1 }]);
    expect(await repo.listLicenses()).toEqual([]);
  });

  it('search is case-insensitive over several fields', async () => {
    await repo.createLicense({ description: 'Adobe Suite', license_key: 'ZZZ' });
    await repo.createLicense({ description: 'Other', license_key: 'ADOBE-123' });
    await repo.createLicense({ description: 'Nothing', license_key: 'k' });
    const found = await repo.listLicenses({ search: 'adobe' });
    expect(found.map((x) => x.description).sort()).toEqual(['Adobe Suite', 'Other']);
  });

  it('search treats LIKE wildcards and quotes literally', async () => {
    await repo.createLicense({ description: '100% sure' });
    await repo.createLicense({ description: 'a_b' });
    await repo.createLicense({ description: 'axb' });
    await repo.createLicense({ description: "o'brien; DROP TABLE licenses" });
    expect((await repo.listLicenses({ search: '%' })).map((x) => x.description)).toEqual(['100% sure']);
    expect((await repo.listLicenses({ search: 'a_b' })).map((x) => x.description)).toEqual(['a_b']);
    expect((await repo.listLicenses({ search: "o'brien" })).length).toBe(1);
    expect((await repo.listLicenses({ search: '\\' })).length).toBe(0);
    expect((await repo.listLicenses()).length).toBe(4);
  });

  it('views separate active, archive and trash', async () => {
    await repo.createLicense({ description: 'act', is_archived: 0 });
    await repo.createLicense({ description: 'arc', is_archived: 1 });
    expect((await repo.listLicenses({ view: 'archive' })).map((x) => x.description)).toEqual(['arc']);
    expect((await repo.listLicenses({ view: 'active' })).map((x) => x.description)).toEqual(['act']);
    expect(await repo.listLicenses({ view: 'trash' })).toEqual([]);
  });

  it('addAttachment stores the sha256 and lists/returns content', async () => {
    const l = await repo.createLicense({ description: 'x' });
    const bytes = new Uint8Array([1, 2, 3, 250]);
    const a = await repo.addAttachment(l.uuid, { name: 'f.bin', mimeType: 'application/x-test', bytes });
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const expected = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(a.sha256).toBe(expected);
    expect(a.file_size).toBe(4);
    expect(a.dirty).toBe(true);
    expect(a.content_synced).toBe(false);
    expect(a.has_content).toBe(true);
    expect(a.uuid).toMatch(/^[0-9a-f]{32}$/);
    expect((await repo.listAttachments(l.uuid)).map((x) => x.uuid)).toEqual([a.uuid]);
    expect(await repo.getAttachmentContent(a.uuid)).toEqual(bytes);
    expect(await repo.getAttachmentContent('nope')).toBeNull();
  });

  it('removeAttachment: hard delete when never synced, tombstone otherwise', async () => {
    const l = await repo.createLicense({ description: 'x' });
    const a = await repo.addAttachment(l.uuid, { name: 'a', bytes: new Uint8Array([1]) });
    const b = await repo.addAttachment(l.uuid, { name: 'b', bytes: new Uint8Array([2]) });
    await store.exec('UPDATE attachments SET base_revision = 3, dirty = 0 WHERE uuid = ?', [b.uuid]);
    await repo.removeAttachment(a.uuid);
    await repo.removeAttachment(b.uuid);
    expect(await repo.listAttachments(l.uuid)).toEqual([]);
    const rows = await store.query<{ uuid: string; deleted: number; dirty: number }>(
      'SELECT uuid, deleted, dirty FROM attachments');
    expect(rows).toEqual([{ uuid: b.uuid, deleted: 1, dirty: 1 }]);
  });

  it('deleting a synced license tombstones its attachments too', async () => {
    const l = await repo.createLicense({ description: 'x' });
    const a = await repo.addAttachment(l.uuid, { name: 'a', bytes: new Uint8Array([1]) });
    await store.exec('UPDATE licenses SET server_id = 7, base_revision = 2 WHERE uuid = ?', [l.uuid]);
    await store.exec('UPDATE attachments SET base_revision = 1, dirty = 0 WHERE uuid = ?', [a.uuid]);
    await repo.deleteLicense(l.uuid);
    expect(await repo.listAttachments(l.uuid)).toEqual([]);
    const rows = await store.query<{ deleted: number; dirty: number }>('SELECT deleted, dirty FROM attachments');
    expect(rows).toEqual([{ deleted: 1, dirty: 1 }]);
  });

  const rowOf = async (uuid: string) =>
    (await store.query('SELECT * FROM licenses WHERE uuid = ?', [uuid]))[0];

  it('pushed-but-not-pulled license (server_id NULL, base_revision 1) gets a tombstone', async () => {
    const l = await repo.createLicense({ description: 'x' });
    await store.exec('UPDATE licenses SET base_revision = 1, dirty = 0 WHERE uuid = ?', [l.uuid]);
    await repo.deleteLicense(l.uuid);
    const rows = await store.query<{ deleted: number; dirty: number }>(
      'SELECT deleted, dirty FROM licenses WHERE uuid = ?', [l.uuid]);
    expect(rows).toEqual([{ deleted: 1, dirty: 1 }]);
  });

  it('attachment with base_revision 1 gets a tombstone', async () => {
    const l = await repo.createLicense({ description: 'x' });
    const a = await repo.addAttachment(l.uuid, { name: 'a', bytes: new Uint8Array([1]) });
    await store.exec('UPDATE attachments SET base_revision = 1, dirty = 0 WHERE uuid = ?', [a.uuid]);
    await repo.removeAttachment(a.uuid);
    const rows = await store.query<{ deleted: number; dirty: number }>(
      'SELECT deleted, dirty FROM attachments WHERE uuid = ?', [a.uuid]);
    expect(rows).toEqual([{ deleted: 1, dirty: 1 }]);
  });

  it('updateLicense rejects server-managed fields and leaves the row unchanged', async () => {
    const l = await repo.createLicense({ description: 'x' });
    const before = await rowOf(l.uuid);
    for (const bad of [{ owner_user_id: 5 }, { server_id: 1 }, { visibility: 'group' }, { base_revision: 9 }]) {
      const name = Object.keys(bad)[0];
      await expect(repo.updateLicense(l.uuid, bad as never)).rejects.toThrow(new RegExp(name));
      expect(await rowOf(l.uuid)).toEqual(before);
    }
    await expect(repo.createLicense({ owner_user_id: 5 } as never)).rejects.toThrow(/owner_user_id/);
    expect((await store.query('SELECT * FROM licenses')).length).toBe(1);
  });

  it('updateLicense on unknown or tombstoned license throws and changes nothing', async () => {
    await expect(repo.updateLicense('0'.repeat(32), { description: 'n' })).rejects.toThrow(/License not found/);
    expect((await store.query('SELECT * FROM licenses')).length).toBe(0);
    const l = await repo.createLicense({ description: 'x' });
    await store.exec('UPDATE licenses SET base_revision = 2, dirty = 0 WHERE uuid = ?', [l.uuid]);
    await repo.deleteLicense(l.uuid);
    const before = await rowOf(l.uuid);
    await expect(repo.updateLicense(l.uuid, { description: 'n' })).rejects.toThrow(/License not found/);
    expect(await rowOf(l.uuid)).toEqual(before);
  });

  it('attachment bytes survive exactly, including empty content', async () => {
    const l = await repo.createLicense({ description: 'x' });
    for (const bytes of [new Uint8Array([0, 255, 0]), new Uint8Array(0)]) {
      const a = await repo.addAttachment(l.uuid, { name: 'f', bytes });
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const expected = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
      expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(a.sha256).toBe(expected);
      expect(a.file_size).toBe(bytes.length);
      expect(a.has_content).toBe(true);
      const content = await repo.getAttachmentContent(a.uuid);
      expect(content).not.toBeNull();
      expect(content).toEqual(bytes);
    }
  });

  it('undefined fields are skipped, explicit null clears', async () => {
    const l = await repo.createLicense({ description: 'keep', product: undefined });
    expect(l.product).toBeNull();
    const u = await repo.updateLicense(l.uuid, { description: undefined, product: 'p' });
    expect(u.description).toBe('keep');
    expect(u.product).toBe('p');
    const n = await repo.updateLicense(l.uuid, { description: null });
    expect(n.description).toBeNull();
  });

  it('search finds a literal backslash', async () => {
    await repo.createLicense({ description: 'a\\b' });
    await repo.createLicense({ description: 'plain' });
    expect((await repo.listLicenses({ search: '\\' })).map((x) => x.description)).toEqual(['a\\b']);
  });

  it('the overview covers archived entries but neither deleted ones nor secrets', async () => {
    const a = await repo.createLicense({ description: 'A', license_key: 'KEY', price_cents: 5, vendor: 'V', expiry_date: '2027-01-01' });
    const b = await repo.createLicense({ description: 'B', is_archived: 1 });
    const c = await repo.createLicense({ description: 'C' });
    await repo.deleteLicense(c.uuid);
    const rows = await repo.listOverview();
    expect(rows.map((r) => r.uuid).sort()).toEqual([a.uuid, b.uuid].sort());
    expect(rows.find((r) => r.uuid === a.uuid)).toMatchObject({ price_cents: 5, vendor: 'V', expiry_date: '2027-01-01' });
    expect(JSON.stringify(rows)).not.toContain('KEY');
  });
});
