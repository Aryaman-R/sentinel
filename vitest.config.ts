import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    // e2e is excluded by `npm test` (runs against dist/, see package.json scripts)
    testTimeout: 20_000,
  },
});
