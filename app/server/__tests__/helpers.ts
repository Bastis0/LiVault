// Test helper for isolated database tests.
//
// IMPORTANT: `app/server/database.ts` reads DB_PATH and opens the database
// at module import. Therefore `process.env.LIVAULT_DB_PATH` must be set
// BEFORE `../database.js` is evaluated — static imports in test files
// would fix the path too early. This module sets the env variable at load
// time and imports `../database.js` only afterwards (dynamic import).
// In test files this helper must be imported before `../database.js`.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-test-'));

/** Path of the isolated test database (file in a fresh temp directory). */
export const testDbPath: string = path.join(tmpDir, 'test.db');

process.env.LIVAULT_DB_PATH = testDbPath;

// Upload directory for the sync content endpoints: lives in the same temp
// directory as the test DB and is removed by closeTestDb(). The routes read
// LIVAULT_UPLOAD_DIR at request time, so the override applies to all tests.
export const testUploadDir: string = path.join(tmpDir, 'uploads');
process.env.LIVAULT_UPLOAD_DIR = testUploadDir;

// Auto-backups and pre-restore backups must never touch app/data.
export const testBackupDir: string = path.join(tmpDir, 'backups');
process.env.LIVAULT_BACKUP_DIR = testBackupDir;

// Passphrase and passwords of the offsite backup.
export const testSecretsDir: string = path.join(tmpDir, 'secrets');
process.env.LIVAULT_SECRETS_DIR = testSecretsDir;

// Dynamic import AFTER setting the env variable.
const database = await import('../database.js');

/** Create the fresh temp DB directory (done at load) and initialize the schema. */
export function createTestDb(): void {
  database.initDatabase();
}

/** Close the database instance and clean up the temp directory best-effort. */
export function closeTestDb(): void {
  try {
    database.getDb().close();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Cleanup is best-effort; the temp directory lives under os.tmpdir() anyway.
    }
  }
}
