import { afterEach, expect, test, vi } from 'vitest'
import { simulateSpaces } from './spaces.js'
import { RUNS, simulateAsync } from './world.js'

afterEach(() => void vi.useRealTimers())

test('people who share a space agree, and those who left read nothing else', async () => {
  const { failures, counts } = await simulateAsync(Math.ceil(RUNS / 20), simulateSpaces)
  expect(failures).toEqual({})
  expect(counts['joins']).toBeGreaterThan(RUNS / 20)
  expect(counts['removals']).toBeGreaterThan(RUNS / 40)
})
