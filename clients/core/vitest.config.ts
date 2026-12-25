import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Each test file may start a real server process; allow for slow startup.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
