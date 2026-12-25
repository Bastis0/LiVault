import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BackupPassphraseError, decryptFile, encryptFile, isEncryptedBackup } from '../backup-crypto.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-crypto-'));
const file = (name: string) => path.join(dir, name);
const PASS = 'richtige-passphrase';
const MARKER = 'GEHEIMER-SCHLUESSEL-1234';

beforeAll(async () => {
  fs.writeFileSync(file('plain.db'), Buffer.concat([Buffer.from(MARKER), crypto.randomBytes(300_000)]));
  await encryptFile(file('plain.db'), file('ok.lvbackup'), PASS);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const rejects = async (data: Buffer, passphrase = PASS) => {
  fs.writeFileSync(file('bad.lvbackup'), data);
  await expect(decryptFile(file('bad.lvbackup'), file('out.db'), passphrase)).rejects.toThrow(BackupPassphraseError);
  expect(fs.existsSync(file('out.db'))).toBe(false);
};

const flipped = (index: number) => {
  const data = fs.readFileSync(file('ok.lvbackup'));
  data[index < 0 ? data.length + index : index] ^= 1;
  return data;
};

describe('encrypted backup files', () => {
  it('returns the original bytes with the right passphrase', async () => {
    await decryptFile(file('ok.lvbackup'), file('back.db'), PASS);
    expect(fs.readFileSync(file('back.db')).equals(fs.readFileSync(file('plain.db')))).toBe(true);
  });

  it('contains no plain text and is recognised by its header', () => {
    expect(fs.readFileSync(file('ok.lvbackup')).includes(MARKER)).toBe(false);
    expect(isEncryptedBackup(file('ok.lvbackup'))).toBe(true);
    expect(isEncryptedBackup(file('plain.db'))).toBe(false);
  });

  it('uses a fresh salt per file', async () => {
    await encryptFile(file('plain.db'), file('second.lvbackup'), PASS);
    expect(fs.readFileSync(file('second.lvbackup')).equals(fs.readFileSync(file('ok.lvbackup')))).toBe(false);
  });

  it('rejects a wrong passphrase and leaves no file', () => rejects(fs.readFileSync(file('ok.lvbackup')), 'falsche-passphrase'));
  it('rejects a changed header', () => rejects(flipped(15)));
  it('rejects changed content', () => rejects(flipped(1000)));
  it('rejects a changed tag', () => rejects(flipped(-1)));
  it('rejects a truncated file', () => rejects(fs.readFileSync(file('ok.lvbackup')).subarray(0, 50_000)));
  it('rejects a file that ends inside the header', () => rejects(fs.readFileSync(file('ok.lvbackup')).subarray(0, 30)));
  it('rejects excessive scrypt costs before deriving a key', async () => {
    const data = fs.readFileSync(file('ok.lvbackup'));
    data[9] = 30;
    const start = Date.now();
    await rejects(data);
    expect(Date.now() - start).toBeLessThan(200);
  });
});
