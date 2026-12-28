import { expect, test } from 'vitest'
import { SpaceOwner, type SpaceSettings } from '../../src/space-owner.js'
import { SpaceReplica } from '../../src/space-replica.js'
import { simulateSpace, type SpaceRules } from './space.js'
import { BROKEN_RUNS, simulate } from './world.js'

const failuresWith = (rules: SpaceRules) => simulate(BROKEN_RUNS, (run) => simulateSpace(run, rules)).failures

test('the simulation notices when the owner only changes the key on the device that removes someone', () => {
  class NoCheck extends SpaceOwner {
    #needsKey = false
    override create(settings: SpaceSettings) {
      super.create(settings)
      this.#needsKey = true
    }
    override removeSeat(seat: string) {
      super.removeSeat(seat)
      this.#needsKey = true
    }
    protected override isCurrentKeySafe() {
      const isSafe = !this.#needsKey
      this.#needsKey = false
      return isSafe
    }
  }
  expect(failuresWith({ Owner: NoCheck })).toHaveProperty('current key known to a removed member')
})

test('the simulation notices when a content key is sent before the removals it takes into account', () => {
  expect(failuresWith({ order: (events) => events.toReversed() })).toHaveProperty('content key given to a removed member')
})

test('the simulation notices when documents stay under a key that new members do not get', () => {
  class NoRelisting extends SpaceReplica {
    protected override isListed() {
      return true
    }
  }
  expect(failuresWith({ Member: NoRelisting })).toHaveProperty('a new device reads something else')
})

test('the simulation notices when the content of a deleted document stays on the relays', () => {
  class NoCleanup extends SpaceReplica {
    protected override leavesContentBehind() {
      return false
    }
  }
  expect(failuresWith({ Member: NoCleanup })).toHaveProperty('deleted content left on a relay')
})
