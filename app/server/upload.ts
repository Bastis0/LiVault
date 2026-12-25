// Multer uploads: attachments and CSV files stay in memory, because they must
// not reach the disk unencrypted. Backups for a restore are too large for that.
import multer from 'multer';
import * as fs from 'fs';
import * as path from 'path';
import { uploadDir } from './config.js';

const safeOriginalName = (name: string) => path.basename(name).replace(/[^\w.-]+/g, '_');

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir());
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const safeName = safeOriginalName(file.originalname || '');
    const ext = path.extname(safeName);
    cb(null, `${uniqueSuffix}${ext}`);
  }
});

export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB Limit
});

/** Backups contain all attachments and may be larger than any single one. */
export const uploadBackup = multer({ storage });

/** Removes an uploaded file that is not kept (temporary or rejected). */
export const discardUpload = (file?: { path: string }) => {
  if (!file) return;
  try {
    fs.rmSync(file.path, { force: true });
  } catch (err) {
    console.error('Could not remove upload:', (err as Error).message);
  }
};
