import { expect, test } from 'vitest'
import { mergeKeyLists, orderKeys, parseKeyList, serializeKeyList, type KeyList } from '../../src/key-list.js'
import { DATA_KIND, dateAfter, replaces, type NostrEvent } from '../../src/nostr.js'
import { Replica } from '../../src/replica.js'
import { Clock } from '../../src/stamp.js'
import { isSame, merge, type DocumentState } from '../../src/state.js'
import { editAtRandom } from './private-data.js'
import { RUNS, simulate, World, type Relay, type Run } from './world.js'

const IDENTITY = 'e'.repeat(64)

/** Devices that already have data connect the same identity, through relays that are down at random (section 11). */
function simulateIdentity({ seed, fail, count }: Run): void {
  const world = new World(seed, 2)
  const { random, relays } = world
  for (const relay of relays) relay.isUp = random.chance(0.6)
  const now = () => world.now
  const expected = new Map<string, DocumentState>()

  const devices = Array.from({ length: 3 }, () => {
    const own = random.hex(64)
    return {
      own,
      createdAt: Math.floor(world.now / 1000) - random.int(100),
      list: new Map() as KeyList,
      listEvent: undefined as NostrEvent | undefined,
      replica: new Replica({ codecs: [world.dataCodec(own)], clock: new Clock(random.hex(16), now), now }),
    }
  })
  type Device = (typeof devices)[number]

  const signList = (device: Device): NostrEvent => ({
    id: random.hex(16),
    kind: DATA_KIND,
    pubkey: IDENTITY,
    created_at: dateAfter(device.listEvent?.created_at ?? 0, world.now),
    tags: [['d', 'unbackend:app']],
    content: serializeKeyList(device.list),
    sig: '',
  })

  const sync = (device: Device, relay: Relay) => {
    for (const event of relay.read(DATA_KIND, [IDENTITY])) {
      device.list = mergeKeyLists(device.list, parseKeyList(event.content) as KeyList)
      if (replaces(event, device.listEvent)) device.listEvent = event
    }
    if (device.list.size === 0) device.list = new Map([[device.own, device.createdAt]])
    if (device.listEvent?.content !== serializeKeyList(device.list)) device.listEvent = signList(device)
    relay.send(device.listEvent!)
    device.replica.useCodecs(orderKeys(device.list).map((key) => world.dataCodec(key)))
    for (const event of relay.read(DATA_KIND, orderKeys(device.list))) device.replica.receive(event)
    for (const event of device.replica.events()) if (relay.send(event)) device.replica.confirm(event)
  }

  for (let step = 0; step < 30; step++) {
    world.now += random.int(5000)
    const device = random.pick(devices)
    const relay = random.pick(relays)
    const choice = random.next()
    if (choice < 0.4) {
      const id = random.pick(['x', 'y'])
      editAtRandom(device.replica, id, world)
      const state = device.replica.state('c', id)!
      expected.set(id, expected.has(id) ? merge(expected.get(id)!, state) : state)
    } else if (choice < 0.85) {
      if (relay.isUp) sync(device, relay)
    } else relay.isUp = !relay.isUp
  }
  for (let round = 0; round < 4; round++)
    for (const device of devices)
      for (const relay of relays) {
        world.now += 1000
        sync(device, relay)
      }

  if (devices[0]!.list.size > 1) count('runs with several keys')
  for (const [id, state] of expected)
    if (!devices.every(({ replica }) => isSame(replica.state('c', id)!, state))) fail('lost edit or different devices')
}

test('devices that connect the same identity separately keep all their data', () => {
  const { failures, counts } = simulate(RUNS, simulateIdentity)
  expect(failures).toEqual({})
  expect(counts['runs with several keys']).toBeGreaterThan(RUNS / 10)
})
