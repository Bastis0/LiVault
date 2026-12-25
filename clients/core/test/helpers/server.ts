import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface TestServer {
  baseUrl: string;
  stop(): Promise<void>;
  adminToken(): Promise<string>;
  /** Web API call as administrator; returns the parsed answer. */
  admin(method: string, path: string, body?: unknown): Promise<any>;
  createUser(u: { username: string; password: string; fullName?: string }): Promise<number>;
}

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../app');
const JWT_SECRET = 'test-secret';

// Servers still running; killed on process exit so an aborted run leaves no orphans.
// The server runs in its own process group (tsx spawns a node child), so we signal the whole group.
const running = new Map<ChildProcess, string>();
function killGroup(p: ChildProcess, sig: NodeJS.Signals): void {
  try {
    process.kill(-p.pid!, sig);
  } catch {
    // group already gone
  }
}
process.on('exit', () => {
  for (const p of running.keys()) killGroup(p, 'SIGKILL');
  for (const d of running.values()) rmSync(d, { recursive: true, force: true });
});
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => process.exit(1));
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => res(port));
    });
  });
}

/** Starts the real server (ES module under tsx, as in production) on a free port with temp data. */
export async function startTestServer(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'livault-core-'));
  const port = await freePort();
  const child = spawn(join(APP_DIR, 'node_modules/.bin/tsx'), ['server/index.ts'], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      LIVAULT_DB_PATH: join(dir, 'test.db'),
      LIVAULT_UPLOAD_DIR: join(dir, 'uploads'),
      LIVAULT_BACKUP_DIR: join(dir, 'backups'),
      LIVAULT_SECRETS_DIR: join(dir, 'secrets'),
      PORT: String(port),
      JWT_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  running.set(child, dir);

  const exited = new Promise<void>((res) => {
    child.once('exit', () => res());
    child.once('error', () => res());
  });
  const cleanup = () => {
    running.delete(child);
    rmSync(dir, { recursive: true, force: true });
  };

  let output = '';
  try {
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`Server start timeout. Output:\n${output}`)), 30_000);
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('Server running on port')) {
          clearTimeout(timer);
          res();
        }
      };
      child.stdout!.on('data', onData);
      child.stderr!.on('data', (c: Buffer) => {
        output += c.toString();
      });
      child.once('error', (e) => {
        clearTimeout(timer);
        rej(new Error(`Could not spawn test server (${(e as Error).message})`));
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rej(new Error(`Server exited early (code ${code}). Output:\n${output}`));
      });
    });
  } catch (err) {
    killGroup(child, 'SIGKILL');
    await exited;
    cleanup();
    throw err;
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  let stopped = false;

  const post = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`POST ${path} -> ${res.status}: ${await res.text()}`);
    return res.json() as Promise<Record<string, any>>;
  };

  const adminToken = async () => (await post('/api/auth/login', { username: 'admin', password: 'admin123' })).token as string;

  return {
    baseUrl,
    adminToken,
    async admin(method, path, body) {
      const res = await fetch(baseUrl + path, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${await adminToken()}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${await res.text()}`);
      return res.json();
    },
    async createUser(u) {
      const token = await adminToken();
      const created = await post(
        '/api/users',
        {
          username: u.username,
          email: `${u.username}@test.local`,
          password: u.password,
          fullName: u.fullName ?? u.username,
          isActive: 1,
          isAdmin: 0,
        },
        token,
      );
      return Number(created.id);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      killGroup(child, 'SIGTERM');
      const killer = setTimeout(() => killGroup(child, 'SIGKILL'), 5_000);
      await exited;
      clearTimeout(killer);
      cleanup();
    },
  };
}
