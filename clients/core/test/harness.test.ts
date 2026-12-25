import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { startTestServer, type TestServer } from './helpers/server.js';
import { openMemoryStore } from './helpers/nodeStore.js';
import { readFileSync } from 'node:fs';
import { LICENSE_FIELDS } from '../src/types.js';

describe('test server', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await startTestServer();
  });
  afterAll(async () => {
    await server?.stop();
  });

  it('is reachable', async () => {
    // Without a production frontend build GET / answers 404; any HTTP answer proves reachability.
    const res = await fetch(`${server.baseUrl}/`);
    expect(res.status).toBeLessThan(500);
  });

  it('issues device tokens', async () => {
    const res = await fetch(`${server.baseUrl}/api/auth/device`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123', name: 't', platform: 'test' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.token).toMatch(/^[0-9a-f]{60}$/);
    expect(body.deviceId).toBeTruthy();
  });

  it('creates a user who can log in', async () => {
    const id = await server.createUser({ username: 'alice', password: 'secret-pw-1' });
    expect(typeof id).toBe('number');
    const res = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'secret-pw-1' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).token).toBeTruthy();
  });
});

describe('test server stop', () => {
  it('terminates the process and frees the port', async () => {
    const server = await startTestServer();
    expect((await fetch(`${server.baseUrl}/`)).status).toBeLessThan(500);
    await server.stop();
    await expect(fetch(`${server.baseUrl}/`)).rejects.toThrow();
  });
});

describe('LICENSE_FIELDS', () => {
  it('has the 28 server fields', () => {
    expect(LICENSE_FIELDS).toHaveLength(28);
    expect(LICENSE_FIELDS[0]).toBe('description');
    expect(LICENSE_FIELDS[21]).toBe('is_archived');
  });

  it('matches app/server/sync/licensing.ts in length and order', () => {
    const src = readFileSync(new URL('../../../app/server/sync/licensing.ts', import.meta.url), 'utf8');
    const block = /export const LICENSE_FIELDS = \[([\s\S]*?)\] as const/.exec(src);
    expect(block).not.toBeNull();
    const names = [...block![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(names).toHaveLength(LICENSE_FIELDS.length);
    expect([...LICENSE_FIELDS]).toEqual(names);
  });
});

describe('memory store', () => {
  it('round-trips text, number, null and bytes', async () => {
    const s = openMemoryStore();
    await s.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b INTEGER, c TEXT, d BLOB)');
    const r = await s.exec('INSERT INTO t (a,b,c,d) VALUES (?,?,?,?)', ['hi', 42, null, new Uint8Array([1, 2, 255])]);
    expect(r.changes).toBe(1);
    expect(r.lastInsertRowid).toBe(1);
    const rows = await s.query<{ a: string; b: number; c: null; d: Uint8Array }>('SELECT * FROM t');
    expect(rows).toHaveLength(1);
    expect(rows[0].a).toBe('hi');
    expect(rows[0].b).toBe(42);
    expect(rows[0].c).toBeNull();
    expect(rows[0].d).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(rows[0].d)).toBe(false);
    expect(Array.from(rows[0].d)).toEqual([1, 2, 255]);
  });

  it('rolls back on error and commits on success', async () => {
    const s = openMemoryStore();
    await s.exec('CREATE TABLE t (v INTEGER)');
    await expect(
      s.transaction(async () => {
        await s.exec('INSERT INTO t VALUES (1)');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await s.query('SELECT * FROM t')).toHaveLength(0);
    const out = await s.transaction(async () => {
      await s.exec('INSERT INTO t VALUES (2)');
      return 'ok';
    });
    expect(out).toBe('ok');
    expect(await s.query('SELECT * FROM t')).toHaveLength(1);
  });

  it('nested transaction rolls back only the inner part', async () => {
    const s = openMemoryStore();
    await s.exec('CREATE TABLE t (v INTEGER)');
    await s.transaction(async () => {
      await s.exec('INSERT INTO t VALUES (1)');
      await expect(
        s.transaction(async () => {
          await s.exec('INSERT INTO t VALUES (2)');
          throw new Error('inner');
        }),
      ).rejects.toThrow('inner');
      await s.exec('INSERT INTO t VALUES (3)');
    });
    const rows = await s.query<{ v: number }>('SELECT v FROM t ORDER BY v');
    expect(rows.map((r) => r.v)).toEqual([1, 3]);
  });

  it('round-trips [0,255,0] and an empty blob via exec/query', async () => {
    const s = openMemoryStore();
    await s.exec('CREATE TABLE b (id INTEGER PRIMARY KEY, d BLOB)');
    await s.exec('INSERT INTO b (d) VALUES (?)', [new Uint8Array([0, 255, 0])]);
    await s.exec('INSERT INTO b (d) VALUES (?)', [new Uint8Array(0)]);
    const rows = await s.query<{ d: Uint8Array | null }>('SELECT d FROM b ORDER BY id');
    expect(rows[0].d).toBeInstanceOf(Uint8Array);
    expect(Array.from(rows[0].d!)).toEqual([0, 255, 0]);
    expect(rows[1].d).not.toBeNull();
    expect(rows[1].d).toBeInstanceOf(Uint8Array);
    expect(rows[1].d!.length).toBe(0);
  });

  it('serializes overlapping transactions (A fully before B)', async () => {
    const s = openMemoryStore();
    await s.exec('CREATE TABLE t (v TEXT)');
    const tick = () => new Promise((r) => setTimeout(r, 20));
    const a = s.transaction(async () => {
      await s.exec("INSERT INTO t VALUES ('A1')");
      await tick();
      await s.exec("INSERT INTO t VALUES ('A2')");
    });
    await tick();
    const b = s.transaction(async () => {
      await s.exec("INSERT INTO t VALUES ('B1')");
    });
    await Promise.all([a, b]);
    const rows = await s.query<{ v: string }>('SELECT v FROM t ORDER BY rowid');
    expect(rows.map((r) => r.v)).toEqual(['A1', 'A2', 'B1']);
  });

  it('keeps B untouched when overlapping A fails', async () => {
    const s = openMemoryStore();
    await s.exec('CREATE TABLE t (v TEXT)');
    const tick = () => new Promise((r) => setTimeout(r, 20));
    const a = s.transaction(async () => {
      await s.exec("INSERT INTO t VALUES ('A1')");
      await tick();
      throw new Error('A failed');
    });
    const aResult = expect(a).rejects.toThrow('A failed');
    await tick();
    const b = s.transaction(async () => {
      await s.exec("INSERT INTO t VALUES ('B1')");
    });
    await Promise.all([aResult, b]);
    const rows = await s.query<{ v: string }>('SELECT v FROM t');
    expect(rows.map((r) => r.v)).toEqual(['B1']);
  });
});
