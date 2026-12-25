// Server configuration: port, CORS and all paths derived from the location of
// this file. Keep path constants HERE (directly below server/): the same
// formula in a subfolder such as routes/ points to the wrong directory.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const PORT = process.env.PORT || 3001;

/** Comma-separated allowlist from CORS_ORIGIN; empty allows all origins. */
export const ALLOWED_ORIGINS = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

export const DB_PATH = process.env.LIVAULT_DB_PATH || path.join(__dirname, '..', 'data', 'licenses.db');

export const FRONTEND_DIR = path.join(__dirname, '..', 'dist');
export const FRONTEND_INDEX = path.join(FRONTEND_DIR, 'index.html');

/**
 * Directory of all uploaded files (attachments, temporary imports). Read per
 * call so that tests can set LIVAULT_UPLOAD_DIR regardless of import order.
 */
export const uploadDir = () => path.resolve(process.env.LIVAULT_UPLOAD_DIR || path.join(__dirname, 'uploads'));

/**
 * Absolute path of a stored attachment (attachments.file_path), or null when it
 * is empty or leaves the upload directory. The value may come from a restored
 * backup, so never join it unchecked.
 */
export const storedUploadPath = (filePath: string | null) => {
  if (!filePath) return null;
  const dir = uploadDir();
  const absolute = path.resolve(dir, filePath);
  return absolute.startsWith(dir + path.sep) ? absolute : null;
};

/** Directory of auto-backups and pre-restore backups; read per call like uploadDir(). */
export const autoBackupDir = () => path.resolve(process.env.LIVAULT_BACKUP_DIR || path.join(__dirname, '..', 'data', 'auto-backups'));

/**
 * Directory for the database key and for the passphrase and passwords of the
 * offsite backup. Not below data/: update.sh copies that folder, so the key would
 * lie next to the backup and a rollback would bring back old passwords. systemd sets STATE_DIRECTORY (/var/lib/livault).
 */
export const secretsDir = () =>
  path.resolve(process.env.LIVAULT_SECRETS_DIR || process.env.STATE_DIRECTORY || path.join(os.homedir(), '.livault'));

/** Key of the database and the local backups. Losing it makes both unreadable. */
export const databaseKeyFile = () => path.join(secretsDir(), 'database.key');

export const ensureDir = (dirPath: string) => {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
};
