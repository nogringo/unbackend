import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // A browser can take more than 10 seconds to start.
    hookTimeout: 60_000,
    testTimeout: Math.max(60_000, Number(process.env.SIM_RUNS ?? 0) * 60),
  },
})
