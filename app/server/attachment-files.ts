// The files behind attachments.file_path. Nothing else reads or writes them:
// they are encrypted with AES-256-GCM, the key is derived from the one of the
// database.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ensureDir, storedUploadPath, uploadDir } from './config.js';
import { getDb as db, isDatabaseEncrypted } from './database.js';
import { existingServerKey } from './db-file.js';

/** Format mark and version, authenticated along with the content. */
const HEADER = Buffer.from('LVFILE\x01', 'latin1');
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

/** The content does not match its check value; other read errors keep their own type. */
export class DamagedAttachmentError extends Error {}

const deriveKey = (serverKey: Buffer) =>
  Buffer.from(crypto.hkdfSync('sha256', serverKey, Buffer.alloc(0), 'livault attachments v1', 32));

/** Header and file name are checked along: swapped files are noticed. */
const context = (file: string) => Buffer.concat([HEADER, Buffer.from(path.basename(file))]);

const encrypt = (content: Buffer, key: Buffer, file: string) => {
  const nonce = crypto.randomBytes(NONCE_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_LENGTH });
  cipher.setAAD(context(file));
  return Buffer.concat([HEADER, nonce, cipher.update(content), cipher.final(), cipher.getAuthTag()]);
};

const decrypt = (data: Buffer, key: Buffer, file: string) => {
  const start = HEADER.length + NONCE_LENGTH;
  const end = data.length - TAG_LENGTH;
  if (end < start) throw new DamagedAttachmentError('attachment file is truncated');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(HEADER.length, start), { authTagLength: TAG_LENGTH });
  decipher.setAAD(context(file));
  decipher.setAuthTag(data.subarray(end));
  try {
    return Buffer.concat([decipher.update(data.subarray(start, end)), decipher.final()]);
  } catch {
    throw new DamagedAttachmentError('attachment file is damaged, swapped or was encrypted with another key');
  }
};

const isEncrypted = (data: Buffer) => data.subarray(0, HEADER.length).equals(HEADER);

const hasEncryptedHeader = (file: string) => {
  const fd = fs.openSync(file, 'r');
  try {
    const start = Buffer.alloc(HEADER.length);
    fs.readSync(fd, start, 0, start.length, 0);
    return isEncrypted(start);
  } finally {
    fs.closeSync(fd);
  }
};

export const sha256Of = (content: Buffer) => crypto.createHash('sha256').update(content).digest('hex');

/** Name for a new file; only the extension of the original name is kept. */
export const newAttachmentName = (originalName: string) => {
  const ext = path.extname(originalName);
  return crypto.randomUUID().replace(/-/g, '') + (/^\.\w{1,20}$/.test(ext) ? ext : '');
};

const partialOf = (target: string) => `${target}.partial`;

const writePartial = (target: string, data: Buffer) => {
  fs.rmSync(partialOf(target), { force: true });
  fs.writeFileSync(partialOf(target), data, { flag: 'wx', mode: 0o640, flush: true });
};

/**
 * Stores the content of an attachment under the given name. Without `serverKey`
 * the file follows the live database: if that could not be encrypted, there is
 * no usable key for the file either.
 */
export const writeAttachment = (name: string, content: Buffer, serverKey?: Buffer) => {
  const target = storedUploadPath(name);
  if (!target) throw new Error('invalid attachment name');
  const key = serverKey ?? (isDatabaseEncrypted() ? existingServerKey() : undefined);
  ensureDir(uploadDir());
  try {
    writePartial(target, key ? encrypt(content, deriveKey(key), target) : content);
    fs.renameSync(partialOf(target), target);
  } catch (err) {
    fs.rmSync(partialOf(target), { force: true });
    throw err;
  }
};

/** A file from an older version whose own content happens to start like HEADER. */
const isOriginal = (filePath: string, data: Buffer) =>
  db().prepare('SELECT 1 FROM attachments WHERE file_path = ? AND sha256 = ?').get(filePath, sha256Of(data)) !== undefined;

/**
 * The original content, undefined if there is no such file. The header decides,
 * because a rollback brings unencrypted files back; without an encrypted
 * database there are no encrypted files. Throws for a damaged file.
 */
export const readAttachment = (filePath: string | null): Buffer | undefined => {
  const file = storedUploadPath(filePath);
  if (!filePath || !file || !fs.existsSync(file)) return undefined;
  const data = fs.readFileSync(file);
  if (!isDatabaseEncrypted() || !isEncrypted(data)) return data;
  const key = deriveKey(existingServerKey());
  try {
    return decrypt(data, key, file);
  } catch (err) {
    if (err instanceof DamagedAttachmentError && isOriginal(filePath, data)) return data;
    throw err;
  }
};

const isPlainFile = (file: string) => {
  try {
    return fs.statSync(file).isFile() && !hasEncryptedHeader(file);
  } catch (err) {
    // Not readable, e.g. owned by root after copying it by hand: reported like
    // the others and must not keep them from being encrypted.
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
};

/** Files of attachments that are not encrypted; a missing file does not count. */
const plainFiles = () => {
  // Deleted attachments are included: their files stay for the sync clients.
  const paths = db().prepare("SELECT DISTINCT file_path FROM attachments WHERE file_path != ''").pluck().all() as string[];
  return paths
    .map(storedUploadPath)
    .filter((file): file is string => !!file && isPlainFile(file));
};

export const countPlainAttachments = () => plainFiles().length;

/**
 * Encrypts files from older versions. Only files the database knows are
 * touched. Each one is read back before it replaces the original; after an
 * error the original stays and the next start tries again.
 */
export const encryptStoredAttachments = (): { encrypted: number; failed: number } => {
  const result = { encrypted: 0, failed: 0 };
  if (!isDatabaseEncrypted()) return result;
  const files = plainFiles();
  if (files.length === 0) return result;
  const key = deriveKey(existingServerKey());
  for (const file of files) {
    try {
      const content = fs.readFileSync(file);
      writePartial(file, encrypt(content, key, file));
      if (!decrypt(fs.readFileSync(partialOf(file)), key, file).equals(content)) throw new Error('the encrypted copy differs');
      fs.renameSync(partialOf(file), file);
      result.encrypted++;
    } catch (err) {
      fs.rmSync(partialOf(file), { force: true });
      console.error(`Attachment ${path.basename(file)} could not be encrypted, it stays as it is:`, (err as Error).message);
      result.failed++;
    }
  }
  return result;
};
