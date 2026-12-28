import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { getPublicKey } from 'nostr-tools/pure'
import { DATA_KIND, SPACE_KIND, tagValue, type NostrEvent } from '../../src/nostr.js'
import { Replica } from '../../src/replica.js'
import { SpaceOwner } from '../../src/space-owner.js'
import { SpaceReplica } from '../../src/space-replica.js'
import type { Role } from '../../src/space-event.js'
import { Clock } from '../../src/stamp.js'
import { contentOf, covers, exists, isSame, merge, mergeAll, type DocumentState } from '../../src/state.js'
import { editAtRandom } from './private-data.js'
import { World, type Relay, type Run } from './world.js'

const OWNER_DATA = 'd'.repeat(64)
const OWNER = 'f'.repeat(64)
const IDS = ['x', 'y']
const DAY = 86_400_000

const secrets = Array.from({ length: 64 }, (_, i) => bytesToHex(new Uint8Array(32).fill(i + 1)))
const seats = secrets.map((secret) => getPublicKey(hexToBytes(secret)))

export interface SpaceRules {
  readonly public?: boolean
  readonly Owner?: typeof SpaceOwner
  readonly Member?: typeof SpaceReplica
  /** How a visitor combines the events of a document. */
  readonly combine?: (states: { readonly state: DocumentState; readonly event: NostrEvent }[]) => DocumentState | undefined
  /** Order in which a device of the owner sends its documents. */
  readonly order?: (events: NostrEvent[]) => NostrEvent[]
}

interface OwnerDevice {
  readonly replica: Replica
  readonly space: SpaceOwner
}

interface MemberDevice {
  readonly seat: string
  readonly replica: SpaceReplica
  readonly clock: { offset: number }
  readonly own: Map<string, DocumentState>
  hadWrongClock: boolean
}

/** Two devices of the owner manage the members while these edit two documents. Anything can be offline or interrupted. */
export function simulateSpace({ seed, fail, count }: Run, rules: SpaceRules = {}): void {
  const { public: isPublic = false, Owner = SpaceOwner, Member = SpaceReplica, combine, order = (events) => events } = rules
  const world = new World(seed)
  const { random, relays } = world
  const removed = new Set<string>()
  const lost: MemberDevice[] = []
  const isLossy = random.chance(0.5)
  const hasStableList = random.chance(0.4)
  const removedBeforeKey = new Map<string, ReadonlySet<string>>()
  const readers = new Map<string, Set<string>>()
  let nextSecret = 0

  const owners: OwnerDevice[] = [0, 1].map(() => {
    const now = world.wallClock(300)
    const replica = new Replica({ codecs: [world.dataCodec(OWNER_DATA)], clock: new Clock(random.hex(16), now), now })
    return { replica, space: new Owner({ replica, codec: world.spaceEventCodec(OWNER, OWNER), now, listedContentKeys: 3 }) }
  })
  const members: MemberDevice[] = []

  const newDevice = (seat: string): MemberDevice => {
    const wall = world.wallClock(300)
    const clock = { offset: 0 }
    const now = () => wall() + clock.offset
    const replica = new Member({
      codec: world.spaceCodec(seat, isPublic),
      spaceCodec: world.spaceEventCodec(OWNER, seat),
      public: isPublic,
      clock: new Clock(random.hex(16), now),
      now,
    })
    return { seat, replica, clock, own: new Map(), hadWrongClock: false }
  }
  const addDevices = (seat: string) => {
    for (let i = 1 + random.int(2); i > 0; i--) members.push(newDevice(seat))
  }
  const addSeat = ({ space }: OwnerDevice, role: Role) => {
    if (nextSecret < secrets.length) addDevices(space.addSeat(secrets[nextSecret++]!, { role }))
  }

  const noteNewKeys = ({ replica }: OwnerDevice) => {
    const states = replica.states('$unbackend')
    const gone = new Set(states.filter(({ id, ...state }) => id.startsWith('member:') && !exists({ id, ...state })).map(({ id }) => id.split(':')[2]!))
    for (const state of states) {
      const key = state.id.startsWith('key:') && (contentOf(state)?.key as string)
      if (key && !removedBeforeKey.has(key)) removedBeforeKey.set(key, gone)
    }
  }
  const readAsOwner = ({ replica, space }: OwnerDevice, relay: Relay) => {
    for (const event of relay.read(DATA_KIND, [OWNER_DATA])) replica.receive(event)
    for (const event of relay.read(SPACE_KIND, [OWNER])) space.receive(event)
  }
  const writeAsOwner = (owner: OwnerDevice, relay: Relay, { isUpToDate = false, canStop = true } = {}) => {
    const spaceEvent = owner.space.event({ isUpToDate })
    noteNewKeys(owner)
    for (const event of order(owner.replica.events())) {
      if (canStop && random.chance(0.03)) return
      if (relay.send(event)) owner.replica.confirm(event)
    }
    if (!spaceEvent || !relay.send(spaceEvent)) return
    owner.space.receive(spaceEvent)
    const opened = world.spaceEventCodec(OWNER, OWNER).open(spaceEvent)
    if (opened.status !== 'ok') return
    for (const key of opened.info.contentKeys) {
      if (!readers.has(key)) readers.set(key, new Set())
      for (const seat of opened.info.members.keys()) {
        readers.get(key)!.add(seat)
        if (removedBeforeKey.get(key)!.has(seat)) fail('content key given to a removed member')
      }
    }
  }
  const read = ({ replica }: MemberDevice, relay: Relay) => {
    for (const event of relay.read(SPACE_KIND, [OWNER])) replica.receiveSpace(event)
    for (const event of relay.read(SPACE_KIND, replica.editors)) replica.receive(event)
  }
  const write = ({ replica }: MemberDevice, relay: Relay) => {
    for (const event of replica.events()) if (relay.send(event)) replica.confirm(event)
  }
  const edit = ({ replica, own }: MemberDevice) => {
    if (replica.role !== 'editor') return
    const id = random.pick(IDS)
    editAtRandom(replica, id, world)
    const state = replica.state('c', id)!
    own.set(id, own.has(id) ? merge(own.get(id)!, state) : state)
    count('edits')
  }

  owners[0]!.space.create({ name: 'Space', public: isPublic, providers: [], owner: OWNER, seat: secrets[nextSecret++]! })
  addDevices(seats[0]!)
  addSeat(owners[0]!, 'editor')
  addSeat(owners[0]!, isPublic ? 'editor' : 'viewer')
  for (const relay of relays) writeAsOwner(owners[0]!, relay, { canStop: false })

  for (let step = 0; step < 110; step++) {
    world.now += random.int(4000)
    const relay = random.pick(relays)
    const owner = random.pick(owners)
    const device = random.pick(members)
    const list = [...owner.space.members()]
    const choice = random.next()
    if (choice < 0.12) {
      if (!relay.isUp) continue
      readAsOwner(owner, relay)
      if (random.chance(0.85)) writeAsOwner(owner, relay)
    } else if (choice < 0.15) {
      const reachable = relays.filter(({ isUp }) => isUp)
      for (const other of reachable) readAsOwner(owner, other)
      for (const other of reachable) writeAsOwner(owner, other, { isUpToDate: true })
    } else if (choice < 0.2) {
      if (list.length > 0 && list.length < 6) addSeat(owner, isPublic || random.chance(0.7) ? 'editor' : 'viewer')
    } else if (choice < 0.26) {
      if (hasStableList || list.length < 3) continue
      const [seat] = random.pick(list)
      removed.add(seat)
      owner.space.removeSeat(seat)
      count('removals')
    } else if (choice < 0.3) {
      if (hasStableList || isPublic || list.length === 0) continue
      const [seat, { role }] = random.pick(list)
      owner.space.setRole(seat, role === 'editor' ? 'viewer' : 'editor')
      count('role changes')
    } else if (choice < 0.58) edit(device)
    else if (choice < 0.94) {
      if (!relay.isUp) continue
      read(device, relay)
      if (random.chance(0.2)) continue
      write(device, relay)
      const hasPublished = device.replica.role === 'editor'
      if (hasStableList && !isLossy && members.length > 1 && random.chance(0.05) && hasPublished) {
        members.splice(members.indexOf(device), 1)
        lost.push(device)
        count('lost devices')
      }
    } else if (choice < 0.95) {
      if (isLossy) relay.clear()
    } else if (choice < 0.96) {
      device.clock.offset = device.clock.offset === 0 ? random.pick([-3, 3]) * DAY : 0
      device.hadWrongClock = true
      count('wrong clocks')
    } else relay.isUp = !relay.isUp
  }

  for (const relay of relays) relay.isUp = true
  for (const { clock } of members) clock.offset = 0
  const syncAll = () => {
    for (const owner of owners)
      for (const relay of relays) {
        world.now += 1000
        readAsOwner(owner, relay)
        writeAsOwner(owner, relay, { canStop: false, isUpToDate: true })
      }
    for (const device of members)
      for (const relay of relays) {
        world.now += 1000
        read(device, relay)
        write(device, relay)
      }
  }
  for (let round = 0; round < 6; round++) syncAll()
  const { signed } = world
  syncAll()
  if (world.signed !== signed) fail('never settles')

  const [list, otherList] = owners.map(({ space }) => space.members())
  if (JSON.stringify([...list!].sort()) !== JSON.stringify([...otherList!].sort())) fail('the devices of the owner differ')
  const spaceEvent = world.spaceEventCodec(OWNER, OWNER).open(relays[0]!.read(SPACE_KIND, [OWNER])[0]!)
  const lastKey = spaceEvent.status === 'ok' ? spaceEvent.info.contentKeys.at(-1) : undefined
  for (const seat of removed) {
    if (list!.has(seat)) fail('removed member back')
    if (!isPublic && readers.get(lastKey!)!.has(seat)) fail('current key known to a removed member')
  }

  const seatsInUse = new Set(members.map(({ seat }) => seat))
  const withRole = (role: Role) => members.filter(({ seat }) => list!.get(seat)?.role === role)
  const editors = withRole('editor')
  if (editors.length === 0 || list!.size === 0) return
  const newcomer = newDevice([...list!.keys()][0]!)
  for (const relay of relays) read(newcomer, relay)

  for (const id of IDS) {
    const state = editors[0]!.replica.state('c', id)
    if (!state) continue
    const isUpToDate = ({ replica }: MemberDevice) => {
      const other = replica.state('c', id)
      return other !== undefined && isSame(other, state)
    }
    if (!editors.every(isUpToDate)) fail('editors differ')
    if (!withRole('viewer').every(isUpToDate)) fail('viewers differ')
    if (!isUpToDate(newcomer)) fail('a new device reads something else')
    for (const { own, hadWrongClock } of editors) if (!hadWrongClock && own.has(id) && !covers(state, own.get(id)!)) fail('lost edit')
    for (const { seat, own, hadWrongClock } of lost)
      if (!hadWrongClock && list!.has(seat) && own.has(id) && !covers(state, own.get(id)!)) fail('lost edit of a lost device')

    for (const relay of relays) {
      const events = relay.read(SPACE_KIND, [...list!.keys()].filter((seat) => list!.get(seat)!.role === 'editor')).filter((event) => tagValue(event, 'd') === `c/${id}`)
      const contentKeys = editors[0]!.replica.info!.contentKeys
      const found = events.flatMap((event) => {
        const opened = world.spaceCodec(undefined, isPublic).open(event, contentKeys)
        return opened.status === 'ok' ? [{ event, state: opened.state }] : []
      })
      if (!exists(state) && found.some((other) => seatsInUse.has(other.event.pubkey) && [...other.state.fields.values()].some((entry) => entry.length === 2 && entry[0] < state.deleted!)))
        fail('deleted content left on a relay')
      if (isPublic) {
        const seen = combine ? combine(found) : mergeAll(found.map((other) => other.state))
        if (!seen || !isSame(seen, state)) fail('a visitor reads something else')
        count('visits')
      }
    }
  }
}
