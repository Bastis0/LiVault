// In-memory rate limiter for password-based logins (backlog fix, Phase 1).
//
// Counts failed login attempts per key (username + client ip). When an
// account/client combination reaches `maxFailures` within `windowMs`, the
// key is blocked until its window expires. A successful login removes the
// key entirely. State is process-local and resets on restart — that is
// acceptable for the single-process homelab deployment; it still slows
// brute-force attempts down substantially. Stale keys are dropped on
// lookup, so memory stays bounded without a sweep timer.
export interface LoginLimiterOptions {
  /** Failed attempts that block a key. Default 10. */
  maxFailures?: number;
  /** Window length in ms, measured from the first failure in the window. Default 15 minutes. */
  windowMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

interface KeyState {
  failures: number;
  windowStart: number;
}

export interface LoginRateLimiter {
  /** True while the key is blocked (window not expired, limit reached). */
  isBlocked(key: string): boolean;
  /** Records one failed attempt for the key. */
  recordFailure(key: string): void;
  /** Removes all failure state for the key (successful login). */
  recordSuccess(key: string): void;
  /** Milliseconds until the key unblocks; 0 when not blocked (for Retry-After). */
  retryAfterMs(key: string): number;
  /** Number of tracked keys, for diagnostics/tests. */
  size(): number;
}

export function createLoginRateLimiter(opts: LoginLimiterOptions = {}): LoginRateLimiter {
  const maxFailures = opts.maxFailures ?? 10;
  const windowMs = opts.windowMs ?? 15 * 60 * 1000;
  const now = opts.now ?? (() => Date.now());
  const states = new Map<string, KeyState>();

  // Deletes expired entries; returns the state for key (or undefined).
  const freshState = (key: string): KeyState | undefined => {
    if (states.size > 0) {
      const t = now();
      for (const [k, s] of states) {
        if (t - s.windowStart >= windowMs) states.delete(k);
      }
    }
    return states.get(key);
  };

  return {
    isBlocked(key) {
      const state = freshState(key);
      return state !== undefined && state.failures >= maxFailures;
    },
    retryAfterMs(key) {
      const state = freshState(key);
      if (state === undefined) return 0;
      const remaining = state.windowStart + windowMs - now();
      return remaining > 0 ? remaining : 0;
    },
    recordFailure(key) {
      const t = now();
      const state = states.get(key);
      if (!state || t - state.windowStart >= windowMs) {
        states.set(key, { failures: 1, windowStart: t });
        return;
      }
      state.failures += 1;
    },
    recordSuccess(key) {
      states.delete(key);
    },
    size() {
      freshState('');
      return states.size;
    }
  };
}
