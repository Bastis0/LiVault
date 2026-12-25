// Tests for the TS bridge between the Tauri frontend and the Rust adapter
// commands. The fakes never execute Rust logic: they only check the command
// names, argument shapes and response conversions, plus the FIFO order of
// transactions (recorded call list).
import { describe, expect, it } from 'vitest';
import {
  base64ToBytes,
  bytesToBase64,
  invokeHttpClient,
  invokeLock,
  invokeSecretStore,
  invokeSqlStore,
  LockFailure,
  type InvokeFn,
} from '../src/lib/bridge.ts';
import { NetworkError } from '../../clients/core/src/http';

// ---- Fake invoke ----

type Recorded = { cmd: string; args?: Record<string, unknown> };

function makeInvoke(respond: (cmd: string, args?: Record<string, unknown>) => unknown) {
  const calls: Recorded[] = [];
  const impl = async (cmd: string, args?: Record<string, unknown>) => {
    calls.push({ cmd, args });
    return respond(cmd, args);
  };
  const invoke = impl as InvokeFn;
  return { invoke, calls };
}

/** Flushes pending microtasks/task queue turns; returns once all current work settled. */
async function settle(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

// ---- 1. base64 <-> Uint8Array ----

describe('base64 conversion', () => {
  it('is byte-exact for known values', () => {
    expect(bytesToBase64(new Uint8Array([0, 255, 0]))).toBe('AP8A');
    expect(base64ToBytes('AP8A')).toEqual(new Uint8Array([0, 255, 0]));
    expect(bytesToBase64(new Uint8Array([]))).toBe('');
    expect(base64ToBytes('')).toEqual(new Uint8Array([]));
    expect(bytesToBase64(new Uint8Array([0]))).toBe('AA==');
    expect(bytesToBase64(new Uint8Array([0, 1]))).toBe('AAE=');
    expect(base64ToBytes('aGVsbG8=')).toEqual(new Uint8Array([104, 101, 108, 108, 111]));
  });

  it('survives 1 MB of random bytes and stays non-ASCII-safe', () => {
    const big = new Uint8Array(1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = Math.floor(Math.random() * 256);
    const encoded = bytesToBase64(big);
    expect(encoded.length).toBe(Math.ceil(big.length / 3) * 4);
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(base64ToBytes(encoded)).toEqual(big);
  });

  it('covers the full byte range', () => {
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    expect(base64ToBytes(bytesToBase64(all))).toEqual(all);
  });

  it('rejects invalid base64', () => {
    expect(() => base64ToBytes('abc!')).toThrow(/invalid base64/);
    expect(() => base64ToBytes('abcdef')).toThrow(/invalid base64/);
    expect(() => base64ToBytes('A===')).toThrow(/invalid base64/);
    expect(() => base64ToBytes('a=b=')).toThrow(/invalid base64/);
    expect(() => base64ToBytes('AA=A')).toThrow(/invalid base64/);
  });
});

// ---- 2. exec/query BLOB conversion ----

describe('invokeSqlStore exec/query', () => {
  it('sends Uint8Array params as b64 strings and maps the exec result', async () => {
    const { invoke, calls } = makeInvoke((cmd) => {
      expect(cmd).toBe('sqlite_exec');
      return { changes: 2, last_insert_rowid: 7 };
    });
    const store = invokeSqlStore(invoke);
    const res = await store.exec('INSERT INTO t VALUES (?, ?)', [
      'plain',
      new Uint8Array([0, 255, 0]),
    ]);
    expect(res).toEqual({ changes: 2, lastInsertRowid: 7 });
    expect(calls[0]?.args?.sql).toBe('INSERT INTO t VALUES (?, ?)');
    expect(calls[0]?.args?.params).toEqual(['plain', 'b64:AP8A']);
  });

  it('converts an empty parameter blob to the bare prefix "b64:"', async () => {
    const { invoke, calls } = makeInvoke(() => ({ changes: 1, last_insert_rowid: 1 }));
    const store = invokeSqlStore(invoke);
    await store.exec('INSERT INTO t VALUES (?)', [new Uint8Array(0)]);
    expect(calls[0]?.args?.params).toEqual(['b64:']);
  });

  it('converts b64-prefixed cells back to Uint8Array, including the empty blob', async () => {
    const { invoke, calls } = makeInvoke((cmd) => {
      expect(cmd).toBe('sqlite_query');
      return [
        { s: 'plain', n: 5, z: null, b: 'b64:AP8A', e: 'b64:', flag: true },
      ];
    });
    const store = invokeSqlStore(invoke);
    const row = (await store.query('SELECT 1'))[0];
    expect(calls[0]?.args?.sql).toBe('SELECT 1');
    expect(row?.s).toBe('plain');
    expect(row?.n).toBe(5);
    expect(row?.z).toBeNull();
    expect(row?.flag).toBe(1);
    expect(row?.b).toEqual(new Uint8Array([0, 255, 0]));
    expect(row?.e).toEqual(new Uint8Array(0));
  });

  it('passes query params through the b64 conversion as well', async () => {
    const { invoke, calls } = makeInvoke(() => []);
    const store = invokeSqlStore(invoke);
    await store.query('SELECT count(*) AS c FROM t WHERE b = ?', [new Uint8Array([1, 2])]);
    expect(calls[0]?.args?.sql).toBe('SELECT count(*) AS c FROM t WHERE b = ?');
    expect(calls[0]?.args?.params).toEqual(['b64:AQI=']);
  });
});

// ---- 3. FIFO transactions ----

describe('invokeSqlStore transaction FIFO', () => {
  it('runs overlapping transactions in call order and frees the mutex after failures', async () => {
    let releaseA: (() => void) | undefined;
    let bDone = false;
    const { invoke, calls } = makeInvoke((cmd) =>
      cmd === 'sqlite_exec' ? { changes: 1, last_insert_rowid: 1 } : undefined,
    );
    const store = invokeSqlStore(invoke);

    const a = store.transaction(async () => {
      await store.exec('INSERT INTO t VALUES (1)');
      await new Promise<void>((r) => (releaseA = r));
      throw new Error('A fails');
    });
    const b = store.transaction(async () => {
      await store.exec('INSERT INTO t VALUES (2)');
      bDone = true;
      return 'B';
    });

    // Wait until A has actually started (it assigned releaseA).
    while (releaseA === undefined) await settle(1);
    releaseA();

    await expect(a).rejects.toThrow('A fails');
    expect(await b).toBe('B');
    expect(bDone).toBe(true);

    // Every A command precedes every B command; A rolled back and released.
    const seq = calls.map((c) => c.cmd);
    const bBegin = seq.lastIndexOf('sqlite_savepoint_begin');
    const aRollback = seq.lastIndexOf('sqlite_savepoint_rollback');
    expect(aRollback).toBeGreaterThanOrEqual(0);
    expect(bBegin).toBeGreaterThan(aRollback);
    // No B command runs before A's release.
    expect(bBegin).toBeGreaterThan(seq.indexOf('sqlite_savepoint_release'));

    // The mutex is free again: a further transaction runs right away.
    await store.transaction(async () => {
      await store.exec('INSERT INTO t VALUES (3)');
      return 'C';
    });
    expect(seq[seq.length - 1]).toBe('sqlite_savepoint_release');
  });
});

// ---- 4. Nested transaction -> clear error ----

describe('invokeSqlStore nested transaction', () => {
  it('rejects with a clear message and frees the mutex afterwards', async () => {
    const { invoke, calls } = makeInvoke((cmd) =>
      cmd === 'sqlite_exec' ? { changes: 1, last_insert_rowid: 1 } : undefined,
    );
    const store = invokeSqlStore(invoke);

    await expect(
      store.transaction(() => store.transaction(async () => 'inner')),
    ).rejects.toThrow('nested transaction not supported in desktop adapter');

    // The inner transaction never reached the savepoint begin of a second
    // block: only the outer savepoint pair happened.
    const seq = calls.map((c) => c.cmd);
    expect(seq).toEqual([
      'sqlite_savepoint_begin',
      'sqlite_savepoint_rollback',
      'sqlite_savepoint_release',
    ]);

    // The store stays usable.
    await store.transaction(async () => {
      await store.exec('after nested');
      return 1;
    });
  });
});

// ---- 7. Savepoint command order ----

describe('savepoint control statements', () => {
  it('issues begin/release around a successful fn with a valid random name', async () => {
    const { invoke, calls } = makeInvoke((cmd) => {
      expect(cmd === 'sqlite_exec' || cmd.startsWith('sqlite_savepoint_')).toBe(true);
      return cmd === 'sqlite_exec' ? { changes: 1, last_insert_rowid: 1 } : undefined;
    });
    const store = invokeSqlStore(invoke);
    const out = await store.transaction(async () => {
      await store.exec('INSERT 1');
      return 'ok';
    });
    expect(out).toBe('ok');
    const seq = calls.map((c) => c.cmd);
    expect(seq).toEqual(['sqlite_savepoint_begin', 'sqlite_exec', 'sqlite_savepoint_release']);
    const beginName = calls[0]?.args?.name;
    expect(beginName).toMatch(/^sp[0-9a-f]{8}$/);
    expect(calls[2]?.args?.name).toBe(beginName);
  });

  it('issues rollback then release when fn throws and rethrows the original error', async () => {
    const { invoke, calls } = makeInvoke((cmd) =>
      cmd === 'sqlite_exec' ? { changes: 1, last_insert_rowid: 1 } : undefined,
    );
    const store = invokeSqlStore(invoke);
    await expect(
      store.transaction(async () => {
        await store.exec('INSERT 2');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const seq = calls.map((c) => c.cmd);
    expect(seq).toEqual([
      'sqlite_savepoint_begin',
      'sqlite_exec',
      'sqlite_savepoint_rollback',
      'sqlite_savepoint_release',
    ]);
    expect(calls[3]?.args?.name).toBe(calls[0]?.args?.name);
  });

  it('uses a new savepoint name per transaction', async () => {
    const { invoke, calls } = makeInvoke((cmd) =>
      cmd === 'sqlite_exec' ? { changes: 1, last_insert_rowid: 1 } : undefined,
    );
    const store = invokeSqlStore(invoke);
    await store.transaction(async () => store.exec('a'));
    await store.transaction(async () => store.exec('b'));
    const names = calls.filter((c) => c.cmd === 'sqlite_savepoint_begin').map((c) => c.args?.name);
    expect(names[0]).toMatch(/^sp[0-9a-f]{8}$/);
    expect(names[1]).toMatch(/^sp[0-9a-f]{8}$/);
    expect(names[0]).not.toBe(names[1]);
  });
});

// ---- 5. SecretStore round trip ----

describe('invokeSecretStore', () => {
  it('round-trips through the secret_* commands', async () => {
    const map = new Map<string, string>();
    const { invoke, calls } = makeInvoke(async (cmd, args) => {
      const key = args?.key as string;
      if (cmd === 'secret_get') return map.get(key) ?? null;
      if (cmd === 'secret_set') {
        map.set(key, args?.value as string);
        return null;
      }
      if (cmd === 'secret_delete') {
        map.delete(key);
        return null;
      }
      throw new Error(`unexpected command ${cmd}`);
    });
    const secrets = invokeSecretStore(invoke);

    expect(await secrets.get('device_key')).toBeNull();
    await secrets.set('device_key', 'opensesame');
    expect(await secrets.get('device_key')).toBe('opensesame');
    expect(calls.map((c) => c.cmd)).toEqual([
      'secret_get',
      'secret_set',
      'secret_get',
    ]);
    expect(calls[1]?.args).toEqual({ key: 'device_key', value: 'opensesame' });

    await secrets.delete('device_key');
    expect(await secrets.get('device_key')).toBeNull();
  });
});

// ---- 6. HttpClient error mapping and response conversion ----

describe('invokeHttpClient', () => {
  it('sends the request as HttpReqDto and converts the response back', async () => {
    const { invoke } = makeInvoke(async (cmd, args) => {
      expect(cmd).toBe('http_request');
      const req = args?.req as Record<string, unknown>;
      expect(req.method).toBe('POST');
      expect(req.url).toBe('http://example.test/api');
      expect(req.headers).toEqual([
        ['authorization', 'Bearer t'],
        ['x-other', 'v'],
      ]);
      expect(req.body_b64).toBe('AP8A');
      return {
        status: 201,
        headers: [
          ['x-test-header', 'Yes'],
          ['content-type', 'text/plain'],
        ],
        body_b64: bytesToBase64(new TextEncoder().encode('hello')),
      };
    });
    const http = invokeHttpClient(invoke);
    const res = await http.request({
      method: 'POST',
      url: 'http://example.test/api',
      headers: { authorization: 'Bearer t', 'x-other': 'v' },
      body: new Uint8Array([0, 255, 0]),
    });
    expect(res.status).toBe(201);
    expect(res.headers).toEqual({ 'x-test-header': 'Yes', 'content-type': 'text/plain' });
    expect(res.body).toEqual(new TextEncoder().encode('hello'));
  });

  it('encodes a string body as UTF-8 base64', async () => {
    const { invoke, calls } = makeInvoke(() => ({
      status: 200,
      headers: [],
      body_b64: bytesToBase64(new Uint8Array(0)),
    }));
    const http = invokeHttpClient(invoke);
    await http.request({ method: 'GET', url: 'http://x.test', body: 'hallo' });
    expect(calls[0]?.args?.req).toMatchObject({ body_b64: 'aGFsbG8=' });
  });

  it('maps a "network:" error string to NetworkError', async () => {
    const { invoke } = makeInvoke(() => {
      throw 'network: connection failed (http://127.0.0.1:1/x)';
    });
    const http = invokeHttpClient(invoke);
    const err = await http
      .request({ method: 'GET', url: 'http://127.0.0.1:1/x' })
      .then(
        () => null,
        (e) => e,
      );
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as NetworkError).name).toBe('NetworkError');
    expect((err as NetworkError).message).toBe('network: connection failed (http://127.0.0.1:1/x)');
  });

  it('maps any other Rust Err to NetworkError with the original text', async () => {
    const { invoke } = makeInvoke(() => {
      throw 'something else unexpectedly';
    });
    const http = invokeHttpClient(invoke);
    await expect(http.request({ method: 'GET', url: 'http://x.test' })).rejects.toThrow(
      'something else unexpectedly',
    );
  });

  it('returns >= 400 responses unchanged (status handling stays in the core)', async () => {
    const { invoke } = makeInvoke(() => ({
      status: 500,
      headers: [['content-type', 'application/json']],
      body_b64: bytesToBase64(new TextEncoder().encode('{"error":"boom"}')),
    }));
    const http = invokeHttpClient(invoke);
    const res = await http.request({ method: 'GET', url: 'http://x.test/boom' });
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toBe('application/json');
    expect(res.body).toEqual(new TextEncoder().encode('{"error":"boom"}'));
  });
});

describe('app lock', () => {
  it('passes the passwords under the names of the Rust commands', async () => {
    const { invoke, calls } = makeInvoke(() => null);
    const lock = invokeLock(invoke);
    await lock.enable('a');
    await lock.unlock('b');
    await lock.change('c', 'd');
    await lock.disable('e');
    await lock.reset();
    expect(calls).toEqual([
      { cmd: 'lock_enable', args: { password: 'a' } },
      { cmd: 'lock_unlock', args: { password: 'b' } },
      { cmd: 'lock_change', args: { old: 'c', new: 'd' } },
      { cmd: 'lock_disable', args: { password: 'e' } },
      { cmd: 'lock_reset', args: {} },
    ]);
  });

  it('turns every rejection into a LockFailure', async () => {
    const answers: unknown[] = [{ code: 'wait', seconds: 8 }, { code: 'neu' }, 'kaputt'];
    const { invoke } = makeInvoke(() => { throw answers.shift(); });
    const lock = invokeLock(invoke);
    const failure = () => lock.unlock('x').then(() => null, (e: LockFailure) => [e instanceof LockFailure, e.code, e.seconds]);
    expect(await failure()).toEqual([true, 'wait', 8]);
    expect(await failure()).toEqual([true, 'failed', 0]);
    expect(await failure()).toEqual([true, 'failed', 0]);
  });
});
