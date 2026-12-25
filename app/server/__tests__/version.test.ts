// Tests for currentVersion(): stamp file preferred, package.json fallback,
// empty file falls through to the fallback.
import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const stampFile = path.join(os.tmpdir(), `livault-ver-${Date.now()}-${Math.round(Math.random() * 1e9)}`);
const { currentVersion } = await import('../version.js');

describe('currentVersion', () => {
  beforeEach(() => {
    delete process.env.LIVAULT_VERSION_FILE;
  });

  it('reads the VERSION stamp file', () => {
    fs.writeFileSync(stampFile, '9.9.9\n');
    process.env.LIVAULT_VERSION_FILE = stampFile;
    expect(currentVersion()).toEqual({ version: '9.9.9', source: 'file' });
  });

  it('falls back when the file is missing', () => {
    process.env.LIVAULT_VERSION_FILE = path.join(os.tmpdir(), 'does-not-exist-ver');
    const r = currentVersion();
    expect(r.source).toBe('package');
    expect(r.version.length).toBeGreaterThanOrEqual(1);
  });

  it('falls back when the file is empty', () => {
    fs.writeFileSync(stampFile, '   \n');
    process.env.LIVAULT_VERSION_FILE = stampFile;
    expect(currentVersion().source).toBe('package');
  });
});
