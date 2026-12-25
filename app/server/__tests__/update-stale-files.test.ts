import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const install = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../Install');

function shellFunction(script: string, name: string): string {
  const text = fs.readFileSync(path.join(install, script), 'utf8');
  const match = text.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'));
  if (!match) throw new Error(`${name} not found in ${script}`);
  return match[0];
}

let root: string;
const write = (file: string, text = 'x') => {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
};
const exists = (file: string) => fs.existsSync(path.join(root, file));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-stale-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('remove_stale_files', () => {
  const run = (...dirs: string[]) =>
    execFileSync('bash', ['-c',
      `set -euo pipefail; IFS=$'\\n\\t'; ENV_FILE="$1"; . ${path.join(install, 'common.sh')}; shift; remove_stale_files "$@"`,
      'bash', path.join(root, 'livault.env'), path.join(root, 'new'), path.join(root, 'app'), ...dirs,
    ], { encoding: 'utf8' });

  it('removes files the package no longer contains and keeps the rest', () => {
    write('new/src/App.tsx');
    write('new/server/index.ts');
    write('app/src/App.tsx');
    write('app/src/components/Old.tsx');
    write('app/server/index.ts');
    write('app/server/old.ts');
    run('src', 'server');
    expect(exists('app/src/App.tsx')).toBe(true);
    expect(exists('app/src/components')).toBe(false);
    expect(exists('app/server/old.ts')).toBe(false);
  });

  it('never touches data, uploads, databases, env files or other folders', () => {
    write('new/server/index.ts');
    const kept = [
      'app/data/licenses.db', 'app/server/uploads/scan.pdf', 'app/server/data/a.txt', 'app/server/x.db',
      'app/server/x.db-wal', 'app/server/.env', 'app/server/.env.local', 'app/node_modules/a/index.js', 'app/own/note.txt', 'app/root.txt',
    ];
    kept.forEach((file) => write(file));
    run('server');
    expect(kept.filter((file) => !exists(file))).toEqual([]);
  });

  it('keeps folders configured in livault.env', () => {
    write('new/server/index.ts');
    write('app/server/my files/scan.pdf');
    write('app/server/secrets/key.json');
    write('app/server/old.ts');
    write('livault.env', `LIVAULT_UPLOAD_DIR="${root}/app/server/my files"\nLIVAULT_SECRETS_DIR=${root}/app/server/secrets/\n`);
    run('server');
    expect(exists('app/server/my files/scan.pdf')).toBe(true);
    expect(exists('app/server/secrets/key.json')).toBe(true);
    expect(exists('app/server/old.ts')).toBe(false);
  });

  // config.ts resolves relative values against the app folder.
  it.each(['server/anhaenge', './server/anhaenge/', 'src/../server//anhaenge'])('keeps the relative folder %s', (value) => {
    write('new/server/index.ts');
    write('app/server/anhaenge/scan.pdf');
    write('app/server/old.ts');
    write('livault.env', `LIVAULT_UPLOAD_DIR=${value}\n`);
    run('server');
    expect(exists('app/server/anhaenge/scan.pdf')).toBe(true);
    expect(exists('app/server/old.ts')).toBe(false);
  });

  // Runs as root in folders the service user owns.
  it('does not follow a symlinked code folder', () => {
    write('new/server/index.ts');
    write('elsewhere/important.txt');
    fs.mkdirSync(path.join(root, 'app'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'app/server'));
    run('server');
    expect(exists('elsewhere/important.txt')).toBe(true);
  });

  it('deletes nothing when the package lacks the folder or it is empty', () => {
    fs.mkdirSync(path.join(root, 'new/public'), { recursive: true });
    write('app/src/App.tsx');
    write('app/public/logo.png');
    run('src', 'public');
    expect(exists('app/src/App.tsx')).toBe(true);
    expect(exists('app/public/logo.png')).toBe(true);
  });
});

describe('livault cleanup', () => {
  const cleanup = (answer: string) =>
    spawnSync('bash', ['-c',
      `set -Euo pipefail; BACKUP_DIR="$1"; KEEP_BACKUPS=5; require_root() { :; }; section() { :; }; kv() { echo "$1: $2"; }
       ok() { echo "$1"; }; info() { echo "$1"; }; err() { echo "$1"; }
       ${shellFunction('livault.sh', 'ask')}\n${shellFunction('livault.sh', 'cmd_cleanup')}\ncmd_cleanup`,
      'bash', path.join(root, 'backup'),
    ], { input: `${answer}\n`, encoding: 'utf8' });

  beforeEach(() => {
    for (let i = 1; i <= 7; i++) write(`backup/2026120${i}000000/data/licenses.db`);
    write('backup/packages/livault.zip');
  });

  it('deletes all but the five newest backups', () => {
    cleanup('j');
    expect(fs.readdirSync(path.join(root, 'backup')).sort()).toEqual([
      '20261203000000', '20261204000000', '20261205000000', '20261206000000', '20261207000000', 'packages',
    ]);
  });

  it('ignores folders that are not named like a backup', () => {
    write('important/file.txt');
    write(`backup/2026\n${root}/important/file.txt`);
    write('backup/2026-alt/file.txt');
    cleanup('j');
    expect(exists('important/file.txt')).toBe(true);
    expect(exists('backup/2026-alt/file.txt')).toBe(true);
    expect(exists('backup/20261201000000')).toBe(false);
  });

  it('deletes nothing without confirmation', () => {
    cleanup('n');
    expect(fs.readdirSync(path.join(root, 'backup'))).toHaveLength(8);
  });
});

describe('check_install_dir', () => {
  const check = (env: string) => {
    write('livault.env', env);
    return spawnSync('bash', ['-c', `set -euo pipefail; APP_DIR="$1/opt"; ENV_FILE="$1/livault.env"; . ${path.join(install, 'common.sh')}; check_install_dir`,
      'bash', root], { encoding: 'utf8' }).status;
  };

  it('accepts own data folders', () => {
    expect(check('PORT=3001\n')).toBe(0);
    expect(check('LIVAULT_UPLOAD_DIR=server/uploads\nLIVAULT_BACKUP_DIR=/srv/backup\nLIVAULT_DB_PATH=data/eigene.db\n')).toBe(0);
    expect(check('LIVAULT_UPLOAD_DIR=server/anhaenge\n')).toBe(0);
  });

  it.each(['LIVAULT_DB_PATH=livault.db', 'LIVAULT_UPLOAD_DIR=server', 'LIVAULT_BACKUP_DIR=../backup', 'LIVAULT_UPLOAD_DIR=dist/up'])(
    'refuses a program folder: %s', (line) => expect(check(`${line}\n`)).toBe(1));

  it('refuses a link that does not belong to root', () => {
    fs.mkdirSync(path.join(root, 'opt'));
    fs.symlinkSync('/etc', path.join(root, 'opt/app'));
    expect(check('')).toBe(1);
  });
});
