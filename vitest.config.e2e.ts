import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    // Each file boots the app on its own in-memory Postgres (PGlite): slow and memory-hungry when all run at once.
    hookTimeout: 60_000,
    maxWorkers: 3,
  },
});
