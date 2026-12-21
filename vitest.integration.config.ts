import { defineConfig } from 'vitest/config';

// Integration tests only (`pnpm test:integration`): they drive the built server against a running,
// throwaway OpenProject (see CONTRIBUTING.md), so `pnpm test` never picks them up.
export default defineConfig({
  test: {
    include: ['packages/*/test-integration/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
