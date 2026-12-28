import { vi } from 'vitest'
import { DATA_KIND } from '../../src/nostr.js'
import { Replica } from '../../src/replica.js'
import { Clock } from '../../src/stamp.js'
import { covers, isSame, merge, parseState, pathOf, type DocumentState } from '../../src/state.js'
import { Sync } from '../../src/sync.js'
import { FakeRelay, FakeSocket, type NetworkAccess, type RelayRules } from './network.js'
import { editAtRandom } from './private-data.js'
import { World, type Random, type Run } from './world.js'

const AUTHOR = 'a'.repeat(64)
const IDS = Array.from({ length: 24 }, (_, i) => `d${i}`)

interface Device {
  readonly replica: Replica
  readonly sync: Sync
  readonly network: NetworkAccess
  readonly own: Map<string, DocumentState>
}

export function randomRules(random: Random): RelayRules {
  return {
    pageSize: random.pick([20, 25, 500]),
    compares: random.pick(['yes', 'yes', 'notice', 'silence'] as const),
    strangers: random.pick(['served', 'served', 'refused', 'fooled', 'ignored'] as const),
    lies: random.chance(0.3),
    maxRate: random.pick([2, 10, Infinity, Infinity]),
    saysRetryAfter: random.chance(0.5),
    remembersDeletions: random.chance(0.5),
    ignoresAddresses: random.chance(0.3),
  }
}

/** The real sync engine, on a network where anything can fail at any time. Time is simulated. */
export async function simulateSync({ seed, fail, count }: Run): Promise<void> {
  const world = new World(seed, 0)
  const { random } = world
  vi.useFakeTimers({ now: world.now })
  const relays = new Map(Array.from({ length: 1 + random.int(3) }, (_, i) => [`wss://relay${i}.example.com`, new FakeRelay(randomRules(random))] as const))
  const expected = new Map<string, DocumentState>()
  const isLossy = random.chance(0.3)

  const devices: Device[] = Array.from({ length: 2 + random.int(3) }, () => {
    const skew = (random.int(1200) - 600) * 1000
    const now = () => Date.now() + skew
    const replica = new Replica({ codecs: [world.dataCodec(AUTHOR)], clock: new Clock(random.hex(16), now), now, maxEventsPerSecond: 4 })
    const network: NetworkAccess = { isOnline: random.chance(0.7), sockets: new Set() }
    const sync = new Sync({ source: replica, relays: [...relays.keys()], webSocket: FakeSocket.to(relays, network, random), random: () => random.next() })
    sync.start()
    return { replica, sync, network, own: new Map() }
  })

  const edit = ({ replica, own }: Device) => {
    for (let i = random.chance(0.1) ? 12 : 1 + random.int(2); i > 0; i--) {
      const id = random.pick(IDS)
      editAtRandom(replica, id, world)
      const state = replica.state('c', id)!
      for (const states of [own, expected]) states.set(id, states.has(id) ? merge(states.get(id)!, state) : state)
      count('edits')
    }
  }

  for (let step = 0; step < 60; step++) {
    await vi.advanceTimersByTimeAsync(random.chance(0.1) ? random.int(120_000) : random.int(4000))
    const device = random.pick(devices)
    const relay = random.pick([...relays.values()])
    const choice = random.next()
    if (choice < 0.55) edit(device)
    else if (choice < 0.7) random.pick([...device.network.sockets, undefined])?.cut({ isSilent: random.chance(0.4) })
    else if (choice < 0.8) {
      device.network.isOnline = !device.network.isOnline
      if (device.network.isOnline) device.sync.wake()
      else for (const socket of [...device.network.sockets]) socket.cut({ isSilent: random.chance(0.4) })
    } else if (choice < 0.9) {
      if (relay.isUp) relay.stop()
      else relay.isUp = true
    } else if (choice < 0.93) {
      if (isLossy) {
        relay.stop()
        relay.events.clear()
        relay.isUp = true
      }
    } else if (!isLossy && devices.length > 1 && device.replica.pending === 0 && device.own.size > 0) {
      await vi.advanceTimersByTimeAsync(3000)
      if (device.replica.pending > 0) continue
      device.sync.stop()
      devices.splice(devices.indexOf(device), 1)
      count('lost devices')
      for (const [id, state] of device.own) expected.set(id, expected.has(id) ? merge(expected.get(id)!, state) : state)
    }
  }

  for (const relay of relays.values()) relay.isUp = true
  for (const { network, sync } of devices) {
    network.isOnline = true
    sync.wake()
  }
  await vi.advanceTimersByTimeAsync(180_000)
  const { signed } = world
  const sent = () => [...relays.values()].reduce((total, { received }) => total + (received.EVENT ?? 0), 0)
  const sentBefore = sent()
  await vi.advanceTimersByTimeAsync(120_000)
  if (world.signed !== signed) fail('never settles')
  if (sent() !== sentBefore) fail('goes on sending')
  if (!devices.every(({ sync }) => sync.status.providers.every(({ state }) => state === 'connected'))) fail('a relay is not connected')
  if (!devices.every(({ replica }) => replica.pending === 0)) fail('changes stay pending')

  for (const [id, state] of expected) {
    const states = devices.map(({ replica }) => replica.state('c', id))
    const stored = [...relays.values()].map((relay) => relay.events.get(`${DATA_KIND}:${AUTHOR}:${pathOf('c', id)}`))
    if (!states.every((other) => other && states[0] && isSame(other, states[0]))) fail('devices differ')
    else if (!covers(states[0]!, state)) fail('lost edit')
    if (!stored.every((event) => event && states[0] && isSame(parseState(event.content) as DocumentState, states[0]))) fail('a relay is not up to date')
  }
  for (const { received } of relays.values()) for (const [type, times] of Object.entries(received)) count(type, times)
  for (const { sync } of devices) sync.stop()
  vi.useRealTimers()
}
