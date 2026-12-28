import { expect, test } from 'vitest'
import { simulateSpace } from './space.js'
import { RUNS, simulate } from './world.js'

test('the members of a space end up with the same documents, and removed members get no new key', () => {
  const { failures, counts } = simulate(RUNS, (run) => simulateSpace(run))
  expect(failures).toEqual({})
  expect(counts.removals).toBeGreaterThan(RUNS)
  expect(counts['role changes']).toBeGreaterThan(RUNS)
  expect(counts['wrong clocks']).toBeGreaterThan(RUNS / 2)
  expect(counts['lost devices']).toBeGreaterThan(RUNS / 20)
})
