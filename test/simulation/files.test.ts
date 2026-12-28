import { afterEach, expect, test, vi } from 'vitest'
import { simulateFiles } from './files.js'
import { RUNS, simulateAsync } from './world.js'

afterEach(() => void vi.useRealTimers())

test('files are where they have to be, whatever servers and devices do', async () => {
  const { failures, counts } = await simulateAsync(Math.ceil(RUNS / 5), simulateFiles)
  expect(failures).toEqual({})
  expect(counts['files in use']).toBeGreaterThan(RUNS / 5)
  expect(counts['files read']).toBeGreaterThan(RUNS / 5)
  expect(counts['killed tabs']).toBeGreaterThan(RUNS / 5)
  expect(counts.breaks).toBeGreaterThan(RUNS / 5)
  expect(counts['choices of servers']).toBeGreaterThan(RUNS / 10)
  expect(counts['locked files']).toBeGreaterThan(0)
  expect(counts['files that could not be added']).toBeGreaterThan(0)
  expect(counts['servers that lost everything']).toBeGreaterThan(0)
})
