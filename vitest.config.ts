import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: Math.max(60_000, Number(process.env.SIM_RUNS ?? 0) * 60),
  },
})
