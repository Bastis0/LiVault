import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupSchedule, CHANGE_DELAY_MS, RETRY_DELAY_MS, START_DELAY_MS } from '../src/lib/backupSchedule';
import { germanError } from '../src/lib/errors';
import { groupByDevice, overdueTargets, stampToDate, unknownCertificate, type OffsiteState, type TargetState } from '../src/lib/offsite';

describe('backup schedule', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('runs after the start and one minute after the last change', async () => {
    const attempt = vi.fn(async () => true);
    const s = new BackupSchedule(attempt);
    s.started();
    await vi.advanceTimersByTimeAsync(START_DELAY_MS);
    expect(attempt).toHaveBeenCalledTimes(1);
    s.changed();
    await vi.advanceTimersByTimeAsync(CHANGE_DELAY_MS - 1000);
    s.changed();
    s.visible();
    await vi.advanceTimersByTimeAsync(CHANGE_DELAY_MS - 1000);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('waits 15 minutes after a failure, whatever happens in between', async () => {
    const attempt = vi.fn(async () => { throw new Error('NAS weg'); });
    const s = new BackupSchedule(attempt);
    s.visible();
    await vi.advanceTimersByTimeAsync(0);
    s.changed();
    s.visible();
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(2);
    s.settingsChanged();
    await vi.advanceTimersByTimeAsync(START_DELAY_MS);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('never runs twice at once and catches up on a change during a run', async () => {
    let finish = (_: boolean) => {};
    const attempt = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const s = new BackupSchedule(attempt);
    s.visible();
    await vi.advanceTimersByTimeAsync(0);
    s.changed();
    await vi.advanceTimersByTimeAsync(CHANGE_DELAY_MS * 2);
    expect(attempt).toHaveBeenCalledTimes(1);
    finish(true);
    await vi.advanceTimersByTimeAsync(CHANGE_DELAY_MS);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('stays quiet after stop', async () => {
    const attempt = vi.fn(async () => true);
    const s = new BackupSchedule(attempt);
    s.started();
    s.stop();
    s.changed();
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(attempt).not.toHaveBeenCalled();
  });
});

describe('offsite helpers', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  const target = (enabled: boolean, pending: string | null): TargetState => ({
    enabled, config: null, password_set: true,
    status: { saved_at: null, error: null, error_at: null, pending_since: pending },
  });
  const state = (smb: TargetState, webdav: TargetState): OffsiteState =>
    ({ passphrase_set: true, device_name: 'PC', own_entries: 1, smb, webdav });

  it('reports only enabled targets that are late by more than 3 days', () => {
    const late = '2026-12-19T11:00:00Z';
    expect(overdueTargets(state(target(true, late), target(false, late)), now)).toEqual([{ kind: 'smb', days: 4 }]);
    expect(overdueTargets(state(target(true, '2026-12-21T12:00:00Z'), target(true, null)), now)).toEqual([]);
  });

  it('reads times and keeps devices with the same name apart', () => {
    expect(stampToDate('2026-12-23T10-15-00-123Z').toISOString()).toBe('2026-12-23T10:15:00.123Z');
    const b = (id: string, stamp: string) => ({ name: stamp, device: 'Handy', id, stamp, size: null });
    expect(groupByDevice([b('a', '3'), b('b', '2'), b('a', '1')]).map((g) => g.backups.length)).toEqual([2, 1]);
  });

  it('understands the error objects of the Rust side', () => {
    const e = { message: 'Das Zertifikat ist nicht bekannt.', fingerprint: 'AB:CD' };
    expect(germanError(e)).toBe('Das Zertifikat ist nicht bekannt.');
    expect(unknownCertificate(e)).toBe('AB:CD');
    expect(unknownCertificate({ message: 'x', fingerprint: null })).toBeNull();
    expect(unknownCertificate('x')).toBeNull();
    expect(germanError('wrong passphrase or not a LiVault backup')).toMatch(/^Die Passphrase stimmt nicht/);
  });
});
