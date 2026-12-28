import { afterEach, expect, test, vi } from 'vitest'
import { simulateAccount } from './account.js'
import { RUNS, simulateAsync } from './world.js'

afterEach(() => void vi.useRealTimers())

test('devices that connect the same identity keep all their data, until one of them erases it', async () => {
  const { failures, counts } = await simulateAsync(Math.ceil(RUNS / 10), simulateAccount)
  expect(failures).toEqual({})
  expect(counts['connections']).toBeGreaterThan(RUNS / 10)
  expect(counts['unfinished erasures']).toBeGreaterThan(0)
})
