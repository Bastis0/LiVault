// Automatic backups of a standalone app to a NAS. The work happens in Rust
// (src-tauri/src/offsite); field names there are snake_case.
import type { InvokeFn } from './bridge';

export type TargetKind = 'smb' | 'webdav';
export const TARGET_KINDS: readonly TargetKind[] = ['smb', 'webdav'];
export const TARGET_TITLES: Record<TargetKind, string> = { smb: 'Windows-Freigabe (SMB)', webdav: 'WebDAV' };

export const MIN_OFFSITE_PASSPHRASE = 12;
/** Shorter outages (weekend trip, NAS restarting) are not worth a hint. */
export const OVERDUE_DAYS = 3;

export interface TargetStatus {
  saved_at: string | null;
  error: string | null;
  error_at: string | null;
  /** Since when there is something this target does not have. */
  pending_since: string | null;
}

export interface TargetState {
  enabled: boolean;
  config: Record<string, string> | null;
  /** The password itself never comes back. */
  password_set: boolean;
  status: TargetStatus;
}

export interface OffsiteState {
  passphrase_set: boolean;
  device_name: string;
  own_entries: number;
  smb: TargetState;
  webdav: TargetState;
}

export interface TargetInput {
  enabled: boolean;
  config: Record<string, string>;
  /** Empty: keep the stored one, as long as the login is unchanged. */
  password?: string;
  fingerprint?: string;
}

export interface RemoteBackup {
  name: string;
  device: string;
  id: string;
  stamp: string;
  size: number | null;
}

export const offsite = (invoke: InvokeFn) => ({
  state: () => invoke<OffsiteState>('offsite_state', {}),
  savePassphrase: (passphrase: string) => invoke<void>('offsite_save_passphrase', { passphrase }),
  saveDeviceName: (name: string) => invoke<void>('offsite_save_device_name', { name }),
  saveTarget: (kind: TargetKind, input: TargetInput) => invoke<void>('offsite_save_target', { kind, input }),
  test: (kind: TargetKind, input: TargetInput) => invoke<void>('offsite_test', { kind, input }),
  run: (manual: boolean) => invoke<boolean>('offsite_run', { manual }),
  list: (kind: TargetKind, input: TargetInput) => invoke<RemoteBackup[]>('offsite_list', { kind, input }),
  fetch: (kind: TargetKind, input: TargetInput, name: string) => invoke<string>('offsite_fetch', { kind, input, name }),
  discard: () => invoke<void>('offsite_discard', {}),
});

/** Fingerprint of an unknown certificate the user may confirm, if that was the problem. */
export function unknownCertificate(e: unknown): string | null {
  const value = (e as { fingerprint?: unknown } | null)?.fingerprint;
  return typeof value === 'string' ? value : null;
}

export const enabledTargets = (state: OffsiteState): TargetKind[] => TARGET_KINDS.filter((k) => state[k].enabled);

/** Enabled targets that have been missing a change for more than OVERDUE_DAYS, with the days. */
export function overdueTargets(state: OffsiteState, now = Date.now()): { kind: TargetKind; days: number }[] {
  return enabledTargets(state).flatMap((kind) => {
    const since = Date.parse(state[kind].status.pending_since ?? '');
    const days = Math.floor((now - since) / 86_400_000);
    return days >= OVERDUE_DAYS && now - since > OVERDUE_DAYS * 86_400_000 ? [{ kind, days }] : [];
  });
}

/** Time in a backup's file name ("2026-12-23T10-15-00-123Z") as a Date. */
export function stampToDate(stamp: string): Date {
  return new Date(stamp.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, 'T$1:$2:$3.$4Z'));
}

export const formatTime = (date: Date | string): string =>
  new Date(date).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });

export function formatSize(bytes: number | null): string {
  if (bytes === null) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB`;
}

/** Backups by device, in the order of their newest file. Two devices may share a name. */
export function groupByDevice(backups: RemoteBackup[]): { id: string; device: string; backups: RemoteBackup[] }[] {
  const groups = new Map<string, { id: string; device: string; backups: RemoteBackup[] }>();
  for (const b of backups) {
    const group = groups.get(b.id);
    if (group) group.backups.push(b);
    else groups.set(b.id, { id: b.id, device: b.device, backups: [b] });
  }
  return [...groups.values()];
}
