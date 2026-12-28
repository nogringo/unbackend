import { expect, test } from 'vitest'
import { replaces, tagValue } from '../../src/nostr.js'
import { SpaceReplica, type SpaceReplicaOptions } from '../../src/space-replica.js'
import { simulateSpace } from './space.js'
import { BROKEN_RUNS, RUNS, simulate } from './world.js'

test('a visitor of a public space reads what its editors wrote, from any relay', () => {
  const { failures, counts } = simulate(RUNS, (run) => simulateSpace(run, { public: true }))
  expect(failures).toEqual({})
  expect(counts.visits).toBeGreaterThan(RUNS)
})

test('the simulation notices a visitor who takes the newest event instead of merging', () => {
  const { failures } = simulate(BROKEN_RUNS, (run) =>
    simulateSpace(run, {
      public: true,
      combine: (found) => found.reduce((newest, other) => (replaces(other.event, newest.event) ? other : newest), found[0]!)?.state,
    }),
  )
  expect(failures).toHaveProperty('a visitor reads something else')
})

test('the simulation notices when nobody sends the events of a lost device to the other relays', () => {
  class OnlyOwnEvents extends SpaceReplica {
    readonly #seat: string | undefined
    constructor(options: SpaceReplicaOptions) {
      super(options)
      this.#seat = options.codec.author
    }
    override events() {
      return super.events().filter((event) => event.pubkey === this.#seat || tagValue(event, 'd') === '')
    }
  }
  // Rare: the last device of a seat has to be lost after it reached some of the relays only.
  const { failures } = simulate(1000, (run) => simulateSpace(run, { public: true, Member: OnlyOwnEvents }))
  expect(failures).toHaveProperty('a visitor reads something else')
})
