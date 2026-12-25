// App lock: when the app locks itself, and the stored setting for it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openMemoryStore } from '../../clients/core/test/helpers/nodeStore';
import { migrate } from '../../clients/core/src/schema';
import { createLockTimer, type LockAfter } from '../src/lib/lockTimer';
import { stateForPage, syncBeforeShow } from '../src/lib/useLock';
import { getLockAfter, setLockAfter } from '../src/lib/settings';

const MIN = 60_000;

function setup(after: LockAfter, mobile: boolean) {
  const clock = { now: 1_000_000_000 };
  const timer = createLockTimer({ after: () => after, now: () => clock.now, mobile });
  return { timer, pass: (ms: number) => { clock.now += ms; } };
}

describe('lock timer on the desktop', () => {
  it('locks after the time without input', () => {
    const { timer, pass } = setup(5, false);
    pass(5 * MIN - 1000);
    expect(timer.tick()).toBe(false);
    pass(1000);
    expect(timer.tick()).toBe(true);
  });

  it('input starts the time again', () => {
    const { timer, pass } = setup(5, false);
    pass(4 * MIN);
    expect(timer.activity()).toBe(false);
    pass(4 * MIN);
    expect(timer.tick()).toBe(false);
  });

  it('the first input after a night asleep locks instead of counting as use', () => {
    const { timer, pass } = setup(5, false);
    pass(8 * 60 * MIN);
    expect(timer.activity()).toBe(true);
    // Still due until the unlock.
    expect(timer.activity()).toBe(true);
    timer.unlocked();
    expect(timer.activity()).toBe(false);
  });

  it('a clock set back locks', () => {
    const { timer, pass } = setup(15, false);
    pass(-1);
    expect(timer.tick()).toBe(true);
  });

  it('hiding the window alone does not lock, "at once" counts as 5 minutes', () => {
    const { timer, pass } = setup(0, false);
    expect(timer.hidden()).toBe(false);
    pass(4 * MIN);
    expect(timer.visible()).toBe(false);
    pass(1 * MIN);
    expect(timer.visible()).toBe(true);
  });

  it('"only at start" never locks', () => {
    const { timer, pass } = setup(-1, false);
    pass(100 * 60 * MIN);
    expect([timer.tick(), timer.activity(), timer.hidden(), timer.visible()]).toEqual([false, false, false, false]);
  });
});

describe('lock timer on the phone', () => {
  it('counts the time in the background only', () => {
    const { timer, pass } = setup(5, true);
    pass(60 * MIN);
    expect([timer.tick(), timer.activity(), timer.hidden()]).toEqual([false, false, false]);
    pass(5 * MIN - 1);
    expect(timer.visible()).toBe(false);
    timer.hidden();
    pass(5 * MIN);
    expect(timer.visible()).toBe(true);
  });

  it('a clock set back in the background locks', () => {
    const { timer, pass } = setup(15, true);
    timer.hidden();
    pass(-1);
    expect(timer.visible()).toBe(true);
  });

  it('"at once" locks when the app is left', () => {
    const { timer } = setup(0, true);
    expect(timer.hidden()).toBe(true);
  });

  it('a file picker of the app gets two minutes, once', () => {
    const { timer, pass } = setup(0, true);
    timer.ownDialog()();
    pass(500);
    expect(timer.hidden()).toBe(false);
    pass(2 * MIN - 1);
    expect(timer.visible()).toBe(false);
    expect(timer.hidden()).toBe(true);

    timer.unlocked();
    timer.ownDialog()();
    expect(timer.hidden()).toBe(false);
    pass(2 * MIN);
    expect(timer.visible()).toBe(true);
  });

  it('a command with a file picker counts for as long as it runs', () => {
    const { timer, pass } = setup(0, true);
    const finished = timer.ownDialog();
    // Writing the backup takes a while before the picker comes up.
    pass(60_000);
    expect(timer.hidden()).toBe(false);
    pass(30_000);
    expect(timer.visible()).toBe(false);
    finished();
    pass(6_000);
    expect(timer.hidden()).toBe(true);
  });

  it('a file picker that never came up gives nothing away later', () => {
    const { timer, pass } = setup(0, true);
    timer.ownDialog()();
    pass(10_000);
    expect(timer.hidden()).toBe(true);
  });

  it('a file picker does not shorten a longer time', () => {
    const { timer, pass } = setup(15, true);
    timer.ownDialog()();
    timer.hidden();
    pass(10 * MIN);
    expect(timer.visible()).toBe(false);
  });
});

describe('lock time setting', () => {
  it('defaults to 5 minutes, also for unknown values', async () => {
    const store = openMemoryStore();
    await migrate(store);
    expect(await getLockAfter(store)).toBe(5);
    for (const v of [0, 5, 15, -1] as const) {
      await setLockAfter(store, v);
      expect(await getLockAfter(store)).toBe(v);
    }
    for (const bad of ['7', '', 'x']) {
      await store.exec("UPDATE sync_state SET value = ? WHERE key = 'lock_after_minutes'", [bad]);
      expect(await getLockAfter(store)).toBe(5);
    }
  });
});

describe('sync before the entries are shown', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** How long the entries stay hidden for this sync. */
  async function hiddenFor(sync: () => Promise<void>): Promise<number> {
    const start = Date.now();
    let end = 0;
    void syncBeforeShow(sync).then(() => { end = Date.now(); });
    await vi.advanceTimersByTimeAsync(10_000);
    return end - start;
  }
  const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  it('waits for the sync, but not longer than two seconds', async () => {
    expect(await hiddenFor(() => after(300))).toBe(300);
    expect(await hiddenFor(() => new Promise(() => {}))).toBe(2000);
  });

  it('a failing sync does not keep the entries hidden', async () => {
    expect(await hiddenFor(() => Promise.reject(new Error('weg')))).toBe(0);
  });
});

describe('page loaded again while the app keeps running', () => {
  const state = (enabled: boolean, locked: boolean) => ({ enabled, locked, biometric: 'off' as const });

  it('asks for the password although the secrets are still open', () => {
    expect(stateForPage(state(true, false), false).locked).toBe(true);
    expect(stateForPage(state(true, false), true).locked).toBe(false);
  });

  it('never locks without the app lock and never opens a locked app', () => {
    expect(stateForPage(state(false, false), false).locked).toBe(false);
    expect(stateForPage(state(true, true), true).locked).toBe(true);
  });
});
