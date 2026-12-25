// Regression test for a bug that vitest hides: under vitest `__dirname` is
// injected into every module, but the real server runs through `tsx` as ES
// modules where it does not exist. A module that uses `__dirname` without
// defining it passes all other tests and then crashes in production
// ("__dirname is not defined", HTTP 500 on every attachment download).
//
// This test therefore loads the module in a child process with the same
// runtime as production (tsx) and calls the function that needs the path.
import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import { createServer, type AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';

const appDir = path.resolve(__dirname, '..', '..');

describe('production runtime (tsx, ES modules)', () => {
  it('resolves the default upload directory without __dirname errors', () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-esm-'));
    try {
      // .mts forces ES-module mode like `tsx server/index.ts` in production
      // (a plain .ts file outside this package would run as CommonJS, where
      // __dirname exists and the bug stays hidden).
      const script = path.join(work, 'probe.mts');
      const config = path.join(appDir, 'server', 'config.ts');
      fs.writeFileSync(script, `import { uploadDir } from ${JSON.stringify(config)};\nconsole.log(uploadDir());\n`);

      // Isolated database; no upload-dir override, so the default is exercised.
      const env = { ...process.env, LIVAULT_DB_PATH: path.join(work, 'probe.db') };
      delete env.LIVAULT_UPLOAD_DIR;

      const out = execFileSync(path.join(appDir, 'node_modules', '.bin', 'tsx'), [script], {
        cwd: appDir,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim().split('\n').pop();

      // Must equal the documented default server/uploads.
      expect(out).toBe(path.join(appDir, 'server', 'uploads'));
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }, 60000);

  it('ends with an error when the port is in use', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-port-'));
    const other = createServer();
    await new Promise<void>(resolve => other.listen(0, resolve));
    try {
      const result = spawnSync(path.join(appDir, 'node_modules', '.bin', 'tsx'), ['server/index.ts'], {
        cwd: appDir,
        env: {
          ...process.env, PORT: String((other.address() as AddressInfo).port), JWT_SECRET: 'x', LIVAULT_DB_PATH: path.join(work, 'x.db'),
          LIVAULT_UPLOAD_DIR: path.join(work, 'up'), LIVAULT_BACKUP_DIR: path.join(work, 'bak'), LIVAULT_SECRETS_DIR: path.join(work, 'sec')
        },
        encoding: 'utf8',
        timeout: 30000
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/Port \d+ ist nicht verfügbar \(EADDRINUSE\)/);
      expect(result.stdout).not.toContain('Server running');
    } finally {
      other.close();
      fs.rmSync(work, { recursive: true, force: true });
    }
  }, 60000);
});
