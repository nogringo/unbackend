import type { Codec } from '../../src/codec.js'
import { DATA_KIND } from '../../src/nostr.js'
import { Replica } from '../../src/replica.js'
import { Clock } from '../../src/stamp.js'
import { exists, isSame, merge, parseState, type DocumentState } from '../../src/state.js'
import { World, type Relay, type Run } from './world.js'

const AUTHOR = 'a'.repeat(64)
const IDS = ['x', 'y']
const FIELDS = ['a', 'b', 'c']

export interface Rules {
  readonly Device?: typeof Replica
  readonly wrapCodec?: (codec: Codec, now: () => number) => Codec
  readonly writesFirst?: boolean
}

export function editAtRandom(replica: Pick<Replica, 'state' | 'set' | 'update' | 'delete'>, id: string, { random }: World): void {
  const state = replica.state('c', id)
  const choice = random.next()
  if (!state || !exists(state) || choice < 0.3) replica.set('c', id, { [random.pick(FIELDS)]: random.int(9), b: random.int(9) })
  else if (choice < 0.85) replica.update('c', id, { [random.pick(FIELDS)]: random.chance(0.1) ? undefined : random.int(9) })
  else replica.delete('c', id)
}

/** The devices of one user edit two documents, with clocks up to 10 minutes wrong and relays that fail or lose everything. */
export function simulatePrivateData({ seed, fail, count }: Run, { Device = Replica, wrapCodec = (codec) => codec, writesFirst = false }: Rules = {}): void {
  const world = new World(seed)
  const { random, relays } = world
  const devices = Array.from({ length: 2 + random.int(3) }, () => {
    const now = world.wallClock(600)
    return new Device({ codecs: [wrapCodec(world.dataCodec(AUTHOR), now)], clock: new Clock(random.hex(16), now), now })
  })
  const expected = new Map<string, DocumentState>()
  const isLossy = random.chance(0.5)

  const read = (device: Replica, relay: Relay) => relay.read(DATA_KIND, [AUTHOR]).forEach((event) => device.receive(event))
  const write = (device: Replica, relay: Relay) => {
    for (const event of device.events()) if (relay.send(event)) device.confirm(event)
  }
  const edit = (device: Replica) => {
    const id = random.pick(IDS)
    editAtRandom(device, id, world)
    const state = device.state('c', id)!
    expected.set(id, expected.has(id) ? merge(expected.get(id)!, state) : state)
    count('edits')
  }

  for (let step = 0; step < 80; step++) {
    world.now += random.int(4000)
    const device = random.pick(devices)
    const relay = random.pick(relays)
    const choice = random.next()
    if (choice < 0.5) edit(device)
    else if (choice < 0.85) {
      if (!relay.isUp) continue
      if (writesFirst) write(device, relay)
      read(device, relay)
      if (random.chance(0.7)) write(device, relay)
      else continue
      if (!isLossy && devices.length > 1 && random.chance(0.1)) {
        devices.splice(devices.indexOf(device), 1)
        count('lost devices')
      }
    } else if (choice < 0.95) relay.isUp = !relay.isUp
    else if (isLossy) relay.clear()
  }

  for (const relay of relays) relay.isUp = true
  const syncAll = () => {
    for (const device of devices)
      for (const relay of relays) {
        world.now += 1000
        read(device, relay)
        write(device, relay)
      }
  }
  for (let round = 0; round < 4; round++) syncAll()
  const { signed } = world
  syncAll()
  if (world.signed !== signed) fail('never settles')

  for (const [id, state] of expected) {
    const states = devices.map((device) => device.state('c', id))
    const stored = relays.map((relay) => relay.read(DATA_KIND, [AUTHOR]).find(({ tags }) => tags[0]![1] === `c/${id}`))
    const all = [...states, ...stored.map((event) => event && (parseState(event.content) as DocumentState))]
    if (!all.every((other) => other && isSame(other, states[0]!))) fail('devices or relays differ')
    else if (!isSame(states[0]!, state)) fail('lost edit')
  }
}
