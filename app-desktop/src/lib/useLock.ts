// State of the app lock for the whole window: locked since the start (nothing can be read yet)
// or covered by the lock screen while the app keeps running underneath.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { invokeLock, type LockApi, type LockState } from './bridge';
import { isAndroid } from './connect';
import { createLockTimer, DEFAULT_LOCK_AFTER, type LockAfter } from './lockTimer';
import { onOwnDialog, tauriInvoke } from './tauri';

const TICK_MS = 5000;
const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const;

/**
 * The Rust part stays unlocked when only the page is loaded again (F5, context menu), and the
 * page forgets that it was covered. So a page counts as locked until it has been opened itself.
 */
export function stateForPage(state: LockState, opened: boolean): LockState {
  return { ...state, locked: state.enabled && (state.locked || !opened) };
}

/** What the app itself may do with the lock. */
export interface AppLock {
  api: LockApi;
  state: LockState;
  /** Covers the app until the password is entered. */
  lockNow: () => void;
  /** Reads the state again after a change in the settings. */
  refresh: () => Promise<void>;
  /** Tells the timer about the stored setting. */
  setAfter: (after: LockAfter) => void;
}

export function useLock() {
  const api = useMemo(() => invokeLock(tauriInvoke), []);
  const [state, setState] = useState<LockState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [masked, setMasked] = useState(false);
  // Phones only: nothing of the app shows until it is decided whether to lock.
  const [covered, setCovered] = useState(false);
  /** Counts unlocks, so that the app can sync before it shows the entries again. */
  const [unlocks, setUnlocks] = useState(0);
  /** This page has shown the app: without a lock or after the password or fingerprint. */
  const opened = useRef(false);
  const after = useRef<LockAfter>(DEFAULT_LOCK_AFTER);
  const mobile = isAndroid();
  const timer = useMemo(
    () => createLockTimer({ after: () => after.current, now: () => Date.now(), mobile }),
    [mobile],
  );

  const refresh = useCallback(async () => {
    try {
      const next = await api.state();
      if (!next.enabled) opened.current = true;
      setState(stateForPage(next, opened.current));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api]);
  useEffect(() => void refresh(), [refresh]);

  const running = state?.enabled === true && !state.locked;
  useEffect(() => {
    if (!running || masked) return;
    // Rendered at once: the event that came too late must not reach the app any more.
    const lock = () => flushSync(() => setMasked(true));
    timer.unlocked();
    const onInput = (e: Event) => {
      if (!timer.activity()) return;
      e.stopImmediatePropagation();
      if (e.cancelable) e.preventDefault();
      lock();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (timer.hidden()) lock();
        else if (mobile) flushSync(() => setCovered(true));
      } else {
        if (timer.visible()) lock();
        setCovered(false);
      }
    };
    const interval = setInterval(() => {
      if (timer.tick()) lock();
    }, TICK_MS);
    for (const name of INPUT_EVENTS) window.addEventListener(name, onInput, { capture: true, passive: false });
    document.addEventListener('visibilitychange', onVisibility);
    const offOwnDialog = onOwnDialog(() => timer.ownDialog());
    return () => {
      clearInterval(interval);
      for (const name of INPUT_EVENTS) window.removeEventListener(name, onInput, { capture: true });
      document.removeEventListener('visibilitychange', onVisibility);
      offOwnDialog();
      setCovered(false);
    };
  }, [running, masked, timer, mobile]);

  /** `verify` checks the password (or fingerprint) and rejects with a LockFailure. */
  const unlock = useCallback(
    async (verify: () => Promise<void>) => {
      await verify();
      opened.current = true;
      const next = await api.state();
      setState(next);
      setMasked(false);
      setUnlocks((n) => n + 1);
    },
    [api],
  );

  // Stable: the app loads its settings in an effect that depends on this.
  const setAfter = useCallback((value: LockAfter) => {
    after.current = value;
  }, []);
  const app = useMemo<AppLock | null>(
    () =>
      state && {
        api,
        state,
        lockNow: () => setMasked(true),
        refresh,
        setAfter,
      },
    [api, state, refresh, setAfter],
  );

  return { api, state, error, masked, covered, unlocks, unlock, refresh, app };
}

/** Runs a sync before the entries are shown, but never keeps the user waiting for long. */
export function syncBeforeShow(sync: () => Promise<void>, ms = 2000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    sync().then(done, done);
  });
}
