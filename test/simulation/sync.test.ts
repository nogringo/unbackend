import { afterEach, expect, test, vi } from 'vitest'
import { simulateSync } from './sync.js'
import { RUNS, simulateAsync } from './world.js'

afterEach(() => void vi.useRealTimers())

test('devices stay in sync through relays and connections that fail', async () => {
  const runs = Math.ceil(RUNS / 5)
  const { failures, counts } = await simulateAsync(runs, simulateSync)
  expect(failures).toEqual({})
  expect(counts['lost devices']).toBeGreaterThan(runs / 4)
})
