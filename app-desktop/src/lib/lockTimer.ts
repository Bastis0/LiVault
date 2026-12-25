// Decides when the running app locks itself. Pure logic; useLock.ts feeds it.
//
// Uses the wall clock: monotonic clocks may stand still while a laptop sleeps. If the clock
// runs backwards the elapsed time is unknown, so that locks as well.

/** Minutes until the app locks: 0 = as soon as it is left (phones only), -1 = only at start. */
export type LockAfter = 0 | 5 | 15 | -1;

export const LOCK_ONLY_AT_START = -1;
export const DEFAULT_LOCK_AFTER: LockAfter = 5;
export const LOCK_CHOICES: readonly LockAfter[] = [0, 5, 15, -1];

/** For a file picker or browser that the app opened itself. */
const OWN_DIALOG_MS = 2 * 60_000;
/** The app must be left this soon after ownDialog(), or it was not because of the dialog. */
const OWN_DIALOG_OPENS_MS = 5000;

/** Every method returning a boolean says: lock now. */
export interface LockTimer {
  /** The user did something. */
  activity(): boolean;
  hidden(): boolean;
  visible(): boolean;
  tick(): boolean;
  /** The app is about to open a file picker or the browser; call the result when it is done. */
  ownDialog(): () => void;
  /** The time starts again. */
  unlocked(): void;
}

export function createLockTimer(opts: { after: () => LockAfter; now: () => number; mobile: boolean }): LockTimer {
  const { after, now, mobile } = opts;
  let lastUse = now();
  let hiddenAt: number | null = null;
  let dialogAt: number | null = null;
  let openDialogs = 0;
  let ownDialog = false;

  const passed = (since: number, limit: number) => {
    const elapsed = now() - since;
    return elapsed < 0 || elapsed >= limit;
  };
  const idle = () => {
    if (mobile || after() === LOCK_ONLY_AT_START) return false;
    return passed(lastUse, (after() || DEFAULT_LOCK_AFTER) * 60_000);
  };
  const away = () => {
    if (hiddenAt === null || after() === LOCK_ONLY_AT_START) return false;
    return passed(hiddenAt, Math.max(after() * 60_000, ownDialog ? OWN_DIALOG_MS : 0));
  };

  return {
    activity() {
      if (idle()) return true;
      lastUse = now();
      return false;
    },
    hidden() {
      if (!mobile) return false;
      hiddenAt = now();
      ownDialog = openDialogs > 0 || (dialogAt !== null && !passed(dialogAt, OWN_DIALOG_OPENS_MS));
      dialogAt = null;
      return away();
    },
    visible() {
      if (!mobile) return idle();
      const lock = away();
      hiddenAt = null;
      return lock;
    },
    tick: idle,
    ownDialog() {
      let finished = false;
      openDialogs += 1;
      dialogAt = now();
      return () => {
        if (!finished) openDialogs -= 1;
        finished = true;
      };
    },
    unlocked() {
      lastUse = now();
      dialogAt = null;
    },
  };
}
