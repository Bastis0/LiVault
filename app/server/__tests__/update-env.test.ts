// The functions of Install/update.sh that carry livault.env over an update.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'Install', 'update.sh');
let dir: string;
let env: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-env-'));
  env = path.join(dir, 'livault.env');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const update = () => execFileSync('bash', ['-c', `
  set -euo pipefail
  eval "$(sed -n '/^read_env_value()/,/^}/p; /^write_env_file()/,/^}/p' "$1")"
  PORT="$(read_env_value "$2" PORT)"
  JWT_SECRET="$(read_env_value "$2" JWT_SECRET)"
  write_env_file "$2" "\${PORT:-3001}" "\${JWT_SECRET:-neu}"
  printf '%s|%s' "$PORT" "$JWT_SECRET"
`, 'bash', script, env], { encoding: 'utf8' });
const lines = () => fs.readFileSync(env, 'utf8').trimEnd().split('\n');

describe('livault.env during an update', () => {
  it('keeps all other lines, even with spaces and without a final newline', () => {
    fs.writeFileSync(env, '# Kommentar\nPORT=4000\nMEIN_NAME=zwei Worte $(touch x)\nJWT_SECRET="ab=c"\nLIVAULT_UPLOAD_DIR=/srv/up');
    expect(update()).toBe('4000|ab=c');
    expect(lines()).toEqual([
      '# Kommentar', 'MEIN_NAME=zwei Worte $(touch x)', 'LIVAULT_UPLOAD_DIR=/srv/up', 'JWT_SECRET=ab=c', 'PORT=4000',
    ]);
    expect(fs.readdirSync(dir)).toEqual(['livault.env']);
  });

  it('is stable over several updates and private', () => {
    fs.writeFileSync(env, 'JWT_SECRET=abc\nCORS_ORIGIN=https://a\n', { mode: 0o644 });
    update();
    const first = lines();
    update();
    expect(lines()).toEqual(first);
    expect(fs.statSync(env).mode & 0o777).toBe(0o600);
  });

  it('creates a missing file', () => {
    expect(update()).toBe('|');
    expect(lines()).toEqual(['JWT_SECRET=neu', 'PORT=3001']);
  });
});
