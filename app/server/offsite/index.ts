// Encrypted copies of the auto-backups on a NAS. The local auto-backup stays
// independent of this: a missing NAS never makes it fail.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import { logAudit } from '../audit.js';
import { exportBackup, getRetention } from '../backup.js';
import { autoBackupDir } from '../config.js';
import { backupTime, expiredBackups } from '../retention.js';
import { getSetting, setSetting } from '../settings.js';
import { readSecrets, writeSecrets, type TargetSecret } from './secrets.js';
import { checkSmbConfig, smbAvailable, smbStore, type SmbConfig } from './smb.js';
import { OffsiteError, type RemoteStore } from './store.js';
import { checkWebdavConfig, webdavStore, type WebdavConfig } from './webdav.js';

export const MIN_PASSPHRASE_LENGTH = 12;
const RETRY_MS = 60 * 60 * 1000;

export const TARGET_IDS = ['smb', 'webdav'] as const;
export type TargetId = (typeof TARGET_IDS)[number];
type TargetConfig = SmbConfig | WebdavConfig;

interface TargetStatus {
  /** Local auto-backup that was copied last. */
  backup?: string;
  copiedAt?: string;
  error?: string;
  errorAt?: string;
  /** Local auto-backup the error belongs to. */
  errorBackup?: string;
}

export interface TargetInput {
  enabled?: unknown;
  config?: Record<string, unknown>;
  /** Empty or missing: keep the stored one, if the address is unchanged. */
  password?: unknown;
  fingerprint?: unknown;
}

const readJson = <T>(key: string): T | undefined => {
  try {
    return JSON.parse(getSetting(key) ?? '') as T;
  } catch {
    return undefined;
  }
};

const isEnabled = (id: TargetId) => getSetting(`offsite_${id}_enabled`) === '1';
const readConfig = (id: TargetId) => readJson<TargetConfig>(`offsite_${id}_config`);
const readStatus = (id: TargetId) => readJson<TargetStatus>(`offsite_${id}_status`) ?? {};
const writeStatus = (id: TargetId, status: TargetStatus) => setSetting(`offsite_${id}_status`, JSON.stringify(status));

const checkConfig = (id: TargetId, input: Record<string, unknown>): TargetConfig =>
  id === 'smb' ? checkSmbConfig(input) : checkWebdavConfig(input);

/** The configuration may come from a restored backup, the secrets never do. */
const bindingOf = (id: TargetId, config: TargetConfig) => {
  if (id === 'webdav') {
    const { url, username } = config as WebdavConfig;
    return JSON.stringify([url, username]);
  }
  const { server, share, username } = config as SmbConfig;
  return JSON.stringify([server.toLowerCase(), share.toLowerCase(), username]);
};

const openStore = (id: TargetId, config: TargetConfig, secret: TargetSecret): RemoteStore =>
  id === 'smb'
    ? smbStore(config as SmbConfig, secret.password)
    : webdavStore(config as WebdavConfig, secret.password, secret.fingerprint);

const resolveInput = (id: TargetId, input: TargetInput) => {
  const config = checkConfig(id, input.config ?? {});
  const boundTo = bindingOf(id, config);
  const stored = readSecrets()[id];
  const known = stored?.boundTo === boundTo ? stored : undefined;
  const password = typeof input.password === 'string' && input.password ? input.password : known?.password;
  const fingerprint = typeof input.fingerprint === 'string' && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(input.fingerprint)
    ? input.fingerprint
    : known?.fingerprint;
  const secret: TargetSecret | undefined = password ? { boundTo, password, ...(fingerprint ? { fingerprint } : {}) } : undefined;
  return { config, secret };
};

export const checkPassphrase = (passphrase: unknown): string => {
  if (typeof passphrase !== 'string' || passphrase.trim().length < MIN_PASSPHRASE_LENGTH) {
    throw new OffsiteError(`Die Passphrase braucht mindestens ${MIN_PASSPHRASE_LENGTH} Zeichen.`);
  }
  return passphrase;
};

export const savePassphrase = (passphrase: unknown) => {
  writeSecrets({ ...readSecrets(), passphrase: checkPassphrase(passphrase) });
};

export const saveTarget = (id: TargetId, input: TargetInput) => {
  const { config, secret } = resolveInput(id, input);
  const enabled = input.enabled === true;
  const secrets = readSecrets();
  if (enabled && !secrets.passphrase) throw new OffsiteError('Bitte zuerst eine Passphrase für die Verschlüsselung festlegen.');
  if (enabled && !secret) throw new OffsiteError('Bitte das Kennwort für das NAS eingeben.');

  const previous = readConfig(id);
  // Without a password for the new address the old one must not stay behind.
  writeSecrets({ ...secrets, [id]: secret });
  setSetting(`offsite_${id}_config`, JSON.stringify(config));
  setSetting(`offsite_${id}_enabled`, enabled ? '1' : '0');
  // A new location has no copy yet; otherwise only the error is outdated.
  const moved = JSON.stringify(previous) !== JSON.stringify(config);
  const { backup, copiedAt } = readStatus(id);
  writeStatus(id, moved ? {} : { backup, copiedAt });
};

export const offsiteState = async () => {
  const secrets = readSecrets();
  const describeTarget = (id: TargetId) => {
    const config = readConfig(id);
    const secret = config && secrets[id]?.boundTo === bindingOf(id, config) ? secrets[id] : undefined;
    const { copiedAt, error, errorAt } = readStatus(id);
    return {
      enabled: isEnabled(id),
      config: config ?? null,
      passwordSet: !!secret,
      fingerprint: secret?.fingerprint ?? null,
      copiedAt: copiedAt ?? null,
      error: error ?? null,
      errorAt: errorAt ?? null,
    };
  };
  return {
    passphraseSet: !!secrets.passphrase,
    smbAvailable: await smbAvailable(),
    running: running !== null,
    smb: describeTarget('smb'),
    webdav: describeTarget('webdav'),
  };
};

const sha256 = async (file: string) => {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
};

const withTempDir = async <T>(task: (dir: string) => Promise<T>): Promise<T> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-offsite-'));
  try {
    return await task(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** Uploads and reads back; the file is known to be complete afterwards. */
const putVerified = async (store: RemoteStore, dir: string, file: string, name: string) => {
  const check = path.join(dir, 'check');
  await store.put(file, name);
  await store.get(name, check);
  const same = (await sha256(file)) === (await sha256(check));
  fs.rmSync(check, { force: true });
  if (!same) throw new OffsiteError('Die Datei kam auf dem NAS nicht unverändert an.');
};

/** Writes, reads and deletes a small file with the given, unsaved values. */
export const testTarget = async (id: TargetId, input: TargetInput) => {
  const { config, secret } = resolveInput(id, input);
  if (!secret) throw new OffsiteError('Bitte das Kennwort für das NAS eingeben.');
  const store = openStore(id, config, secret);
  await withTempDir(async dir => {
    const file = path.join(dir, 'probe');
    fs.writeFileSync(file, crypto.randomBytes(1024));
    const name = `livault-test-${crypto.randomBytes(6).toString('hex')}`;
    await store.list();
    let failed = true;
    try {
      await putVerified(store, dir, file, name);
      failed = false;
    } finally {
      // After a failure the first error matters, not the one from cleaning up.
      await store.remove(name).catch(err => { if (!failed) throw err; });
    }
  });
};

const newestBackup = (): string | undefined => {
  if (!fs.existsSync(autoBackupDir())) return undefined;
  // The names sort by time.
  return fs.readdirSync(autoBackupDir()).filter(name => backupTime(name)).sort().pop();
};

const remoteName = (backup: string) => backup.replace(/^auto-backup-(.*)\.db$/, 'livault-$1.lvbackup');
const localName = (remote: string) => remote.replace(/^livault-(.*)\.lvbackup$/, 'auto-backup-$1.db');

const copyTo = async (id: TargetId, encrypted: string, dir: string, backup: string) => {
  const config = readConfig(id);
  if (!config) throw new OffsiteError('Das Ziel ist nicht eingerichtet.');
  const secret = readSecrets()[id];
  if (!secret || secret.boundTo !== bindingOf(id, config)) throw new OffsiteError('Für dieses Ziel ist kein Kennwort gespeichert.');
  const retention = getRetention();
  // Checked again: a restored database may bring its own configuration.
  const store = openStore(id, checkConfig(id, { ...config }), secret);

  const name = remoteName(backup);
  const before = await store.list();
  await putVerified(store, dir, encrypted, `${name}.partial`);
  if (before.includes(name)) await store.remove(name);
  await store.rename(`${name}.partial`, name);

  const leftovers = before.filter(n => n.endsWith('.partial') && n !== `${name}.partial`);
  const complete = [...new Set([...before.filter(n => !n.endsWith('.partial')), name])];
  const expired = expiredBackups(complete.map(localName), retention).map(remoteName);
  for (const old of [...leftovers, ...expired]) await store.remove(old);
};

const copyAll = async (backup: string, targets: TargetId[]) => {
  const fail = (id: TargetId, err: unknown) => {
    const message = err instanceof OffsiteError ? err.message : 'Die Kopie auf das NAS ist fehlgeschlagen.';
    console.error(`offsite backup (${id}) failed:`, (err as Error).message);
    const status = readStatus(id);
    if (status.error !== message) logAudit({ action: 'backup.offsite.error', details: `${id}: ${message}` });
    writeStatus(id, { ...status, error: message, errorAt: new Date().toISOString(), errorBackup: backup });
  };

  try {
    await withTempDir(async dir => {
      const { passphrase } = readSecrets();
      if (!passphrase) throw new OffsiteError('Es ist keine Passphrase für die Verschlüsselung gespeichert.');
      const encrypted = path.join(dir, 'encrypted');
      await exportBackup(path.join(autoBackupDir(), backup), encrypted, passphrase);
      for (const id of targets) {
        try {
          await copyTo(id, encrypted, dir, backup);
          writeStatus(id, { backup, copiedAt: new Date().toISOString() });
          logAudit({ action: 'backup.offsite.copy', details: `${id}: ${remoteName(backup)}` });
        } catch (err) {
          fail(id, err);
        }
      }
    });
  } catch (err) {
    targets.forEach(id => fail(id, err));
  }
};

let running: Promise<void> | null = null;

/** Copies the newest auto-backup to all enabled targets; one run at a time. */
export const copyOffsite = (targets: TargetId[] = TARGET_IDS.filter(isEnabled)): Promise<void> => {
  if (running) return running;
  const backup = newestBackup();
  if (!backup || targets.length === 0) return Promise.resolve();
  running = copyAll(backup, targets).finally(() => { running = null; });
  return running;
};

/** Enabled targets without the newest backup; a failed one waits an hour. */
export const offsiteTick = (now = Date.now()): Promise<void> => {
  const backup = newestBackup();
  const due = TARGET_IDS.filter(id => {
    if (!backup || !isEnabled(id)) return false;
    const status = readStatus(id);
    if (status.backup === backup && !status.error) return false;
    return status.errorBackup !== backup || now - Date.parse(status.errorAt ?? '') >= RETRY_MS;
  });
  return due.length > 0 ? copyOffsite(due) : Promise.resolve();
};

export const startOffsiteScheduler = () => {
  const check = () => {
    try {
      offsiteTick().catch(err => console.error('offsite backup failed:', (err as Error).message));
    } catch (err) {
      console.error('offsite backup failed:', (err as Error).message);
    }
  };
  setInterval(check, 60 * 1000).unref();
};
