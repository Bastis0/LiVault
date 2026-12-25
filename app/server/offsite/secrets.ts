// Passphrase and passwords of the backup targets and the mail server, kept in a file only the service can read.
// Never in the database: every backup contains the whole database.
import * as fs from 'fs';
import * as path from 'path';
import { ensureDir, secretsDir } from '../config.js';
import { OffsiteError } from './store.js';

export interface TargetSecret {
  /** Address and account the password was entered for; it is never sent elsewhere. */
  boundTo: string;
  password: string;
  /** SHA-256 fingerprint of a certificate the administrator confirmed. */
  fingerprint?: string;
}

export interface Secrets {
  passphrase?: string;
  smb?: TargetSecret;
  webdav?: TargetSecret;
  /** Outgoing mail; without a login the password is empty, the binding is still required. */
  mail?: TargetSecret;
}

const secretsFile = () => path.join(secretsDir(), 'backup-secrets.json');

export const readSecrets = (): Secrets => {
  let content: string;
  try {
    content = fs.readFileSync(secretsFile(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  try {
    return JSON.parse(content) as Secrets;
  } catch {
    // Never echo the content.
    throw new OffsiteError('Die Datei mit den Zugangsdaten ist beschädigt.');
  }
};

export const writeSecrets = (secrets: Secrets) => {
  ensureDir(secretsDir());
  const temporary = `${secretsFile()}.new`;
  fs.rmSync(temporary, { force: true });
  fs.writeFileSync(temporary, JSON.stringify(secrets), { mode: 0o600 });
  fs.renameSync(temporary, secretsFile());
};
