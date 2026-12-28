import { expect, test } from 'vitest'
import { Replica } from '../../src/replica.js'
import type { DocumentState } from '../../src/state.js'
import { simulatePrivateData } from './private-data.js'
import { BROKEN_RUNS, RUNS, simulate } from './world.js'

test('the devices of a user end up with the same documents and lose no edit', () => {
  const { failures, counts } = simulate(RUNS, (run) => simulatePrivateData(run))
  expect(failures).toEqual({})
  expect(counts.edits).toBeGreaterThan(RUNS * 10)
  expect(counts['lost devices']).toBeGreaterThan(RUNS / 4)
})

test('the simulation notices when the newest state replaces the others instead of being merged', () => {
  class NewestWins extends Replica {
    protected override combine(_known: DocumentState, received: DocumentState): DocumentState {
      return received
    }
  }
  const { failures } = simulate(BROKEN_RUNS, (run) => simulatePrivateData(run, { Device: NewestWins }))
  expect(failures).toHaveProperty('lost edit')
})

test('the simulation notices when a device writes to a relay before reading it', () => {
  const { failures } = simulate(BROKEN_RUNS, (run) => simulatePrivateData(run, { writesFirst: true }))
  expect(failures).toHaveProperty('lost edit')
})

test('the simulation notices when events are dated by the clock of the device alone', () => {
  const { failures } = simulate(BROKEN_RUNS, (run) =>
    simulatePrivateData(run, {
      wrapCodec: (codec, now) => ({ ...codec, seal: (state) => codec.seal(state, Math.floor(now() / 1000)) }),
    }),
  )
  expect(failures).not.toEqual({})
})
