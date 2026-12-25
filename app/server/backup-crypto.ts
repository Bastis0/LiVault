// Encrypted backup files for copies outside the server (.lvbackup).
//
// Layout: 41-byte header, AES-256-GCM ciphertext, 16-byte tag. The header holds
// everything needed to derive the key from the passphrase and is authenticated
// as additional data. Only primitives from Node's crypto module are used.
//
// Version 1 holds a plain database. In version 2 the database is encrypted
// itself and the content starts with its key, made for this one file. So
// neither writing nor reading puts a readable database on the disk.
import * as crypto from 'crypto';
import * as fs from 'fs';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';

const MAGIC = Buffer.from('LIVAULTB');
const DATABASE_KEY_LENGTH = 32;
const SALT_AT = MAGIC.length + 4 + 1;
const IV_AT = SALT_AT + 16;
const HEADER_LENGTH = IV_AT + 12;
const TAG_LENGTH = 16;

const COST = { logN: 16, r: 8, p: 2 };

const scrypt = promisify<string, Buffer, number, crypto.ScryptOptions, Buffer>(crypto.scrypt);

/** Wrong passphrase or damaged file; GCM cannot tell the two apart. */
export class BackupPassphraseError extends Error {
  constructor(message = 'Falsche Passphrase oder beschädigte Sicherungsdatei.') {
    super(message);
  }
}

const deriveKey = (passphrase: string, salt: Buffer, { logN, r, p }: typeof COST) => {
  const N = 2 ** logN;
  // Same passphrase typed on another system must give the same key.
  return scrypt(passphrase.normalize('NFC'), salt, 32, { N, r, p, maxmem: 256 * N * r });
};

const readAt = (file: string, position: number, length: number) => {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, position);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
};

export const isEncryptedBackup = (file: string) => readAt(file, 0, MAGIC.length).equals(MAGIC);

/** databaseKey: key of the encrypted database in `source`. Use exportBackup() (backup.ts) for backups. */
export const encryptFile = async (source: string, target: string, passphrase: string, databaseKey?: Buffer): Promise<void> => {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const header = Buffer.concat([MAGIC, Buffer.from([databaseKey ? 2 : 1, COST.logN, COST.r, COST.p, 0]), salt, iv]);
  const cipher = crypto.createCipheriv('aes-256-gcm', await deriveKey(passphrase, salt, COST), iv);
  cipher.setAAD(header);
  try {
    fs.writeFileSync(target, header, { mode: 0o600 });
    const content = async function* () {
      if (databaseKey) yield databaseKey;
      yield* fs.createReadStream(source);
    };
    await pipeline(content, cipher, fs.createWriteStream(target, { flags: 'a' }));
    fs.appendFileSync(target, cipher.getAuthTag());
  } catch (err) {
    fs.rmSync(target, { force: true });
    throw err;
  }
};

/** Cuts the first bytes off a stream and keeps them. */
const takeStart = (length: number) => {
  let start = Buffer.alloc(0);
  const rest = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const missing = length - start.length;
      if (missing > 0) start = Buffer.concat([start, chunk.subarray(0, missing)]);
      done(null, chunk.subarray(Math.max(0, missing)));
    }
  });
  return { rest, start: () => start };
};

/**
 * The target exists afterwards only if the whole file passed authentication.
 * Returns the key of the database in it, or undefined if that is not encrypted.
 */
export const decryptFile = async (source: string, target: string, passphrase: string): Promise<Buffer | undefined> => {
  const size = fs.statSync(source).size;
  const header = readAt(source, 0, HEADER_LENGTH);
  if (size <= HEADER_LENGTH + TAG_LENGTH || !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupPassphraseError();
  const [version, logN, r, p] = header.subarray(MAGIC.length);
  if (version !== 1 && version !== 2) throw new BackupPassphraseError('Diese Sicherungsdatei stammt von einer neueren LiVault-Version.');
  // The values come from the file: unchecked they could exhaust the memory.
  if (logN < 14 || logN > 18 || r !== 8 || p < 1 || p > 4) throw new BackupPassphraseError();

  const key = await deriveKey(passphrase, header.subarray(SALT_AT, IV_AT), { logN, r, p });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, header.subarray(IV_AT), { authTagLength: TAG_LENGTH });
  decipher.setAAD(header);
  decipher.setAuthTag(readAt(source, size - TAG_LENGTH, TAG_LENGTH));
  try {
    const content = fs.createReadStream(source, { start: HEADER_LENGTH, end: size - TAG_LENGTH - 1 });
    const output = fs.createWriteStream(target, { mode: 0o600 });
    if (version === 1) {
      await pipeline(content, decipher, output);
      return undefined;
    }
    const key = takeStart(DATABASE_KEY_LENGTH);
    await pipeline(content, decipher, key.rest, output);
    if (key.start().length !== DATABASE_KEY_LENGTH) throw new BackupPassphraseError();
    return key.start();
  } catch (err) {
    fs.rmSync(target, { force: true });
    // File system errors (disk full) carry a syscall, a failed authentication does not.
    if ((err as NodeJS.ErrnoException).syscall) throw err;
    throw new BackupPassphraseError();
  }
};
