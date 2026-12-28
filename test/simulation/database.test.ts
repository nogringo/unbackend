import { afterEach, expect, test, vi } from 'vitest'
import { simulateDatabase } from './database.js'
import { RUNS, simulateAsync } from './world.js'

afterEach(() => void vi.useRealTimers())

test('what the app was told to be safe survives killed tabs, lost devices and other providers', async () => {
  const { failures, counts } = await simulateAsync(Math.ceil(RUNS / 5), simulateDatabase)
  expect(failures).toEqual({})
  expect(counts['killed tabs']).toBeGreaterThan(RUNS / 5)
  expect(counts['refused edits']).toBeGreaterThan(0)
  expect(counts['choices of providers']).toBeGreaterThan(RUNS / 10)
  expect(counts['lost devices']).toBeGreaterThan(RUNS / 50)
  expect(counts['closed providers']).toBeGreaterThan(0)
})
