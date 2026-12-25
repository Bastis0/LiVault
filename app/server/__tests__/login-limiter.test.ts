// Unit tests for the in-memory login rate limiter (backlog fix, Phase 1).
// The limiter counts FAILED login attempts per key (username + ip) inside a
// sliding-by-start window; once the limit is reached the key is blocked until
// the window expires. A successful login clears the count.
import { describe, it, expect } from 'vitest';
import { createLoginRateLimiter } from '../login-limiter.js';

const build = () => {
  let now = 1_000_000;
  const limiter = createLoginRateLimiter({ maxFailures: 3, windowMs: 60_000, now: () => now });
  const advance = (ms: number) => { now += ms; };
  return { limiter, advance };
};

describe('login rate limiter', () => {
  it('blocks a key after the configured number of failed attempts', () => {
    const { limiter } = build();
    limiter.recordFailure('admin@1');
    expect(limiter.isBlocked('admin@1')).toBe(false);
    limiter.recordFailure('admin@1');
    expect(limiter.isBlocked('admin@1')).toBe(false);
    limiter.recordFailure('admin@1');
    expect(limiter.isBlocked('admin@1')).toBe(true);
  });

  it('is per key: other usernames or IPs are not blocked by one key', () => {
    const { limiter } = build();
    for (let i = 0; i < 3; i++) limiter.recordFailure('admin@1');
    expect(limiter.isBlocked('admin@2')).toBe(false);
    expect(limiter.isBlocked('bob@1')).toBe(false);
  });

  it('unblocks after the window has passed', () => {
    const { limiter, advance } = build();
    for (let i = 0; i < 3; i++) limiter.recordFailure('admin@1');
    advance(59_000);
    expect(limiter.isBlocked('admin@1')).toBe(true);
    advance(1_001);
    expect(limiter.isBlocked('admin@1')).toBe(false);
  });

  it('a successful login resets the failure count', () => {
    const { limiter } = build();
    limiter.recordFailure('admin@1');
    limiter.recordFailure('admin@1');
    limiter.recordSuccess('admin@1');
    limiter.recordFailure('admin@1');
    expect(limiter.isBlocked('admin@1')).toBe(false);
  });

  it('forgets stale keys when queried, so memory stays bounded', () => {
    const { limiter, advance } = build();
    limiter.recordFailure('alt@1');
    advance(119_000); // two windows later
    expect(limiter.isBlocked('irrelevant@2')).toBe(false);
    // The stale entry must be gone, not accumulate forever.
    expect(limiter.size()).toBe(0);
  });
});
