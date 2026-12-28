import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { getPublicKey } from 'nostr-tools/pure'
import { vi } from 'vitest'
import { open, type Database } from '../../src/database.js'
import type { Snapshot } from '../../src/collection.js'
import { decodeInvite } from '../../src/invite.js'
import type { Space } from '../../src/space.js'
import { SPACE_KIND } from '../../src/nostr.js'
import { Replica } from '../../src/replica.js'
import type { Role } from '../../src/space-event.js'
import { SpaceReplica } from '../../src/space-replica.js'
import { Clock } from '../../src/stamp.js'
import { covers, exists, isSame, merge, mergeAll, type DocumentState } from '../../src/state.js'
import { MemoryStorage } from '../../src/storage.js'
import { FragileStorage, ignoreFullDisk, isSameList } from './database.js'
import { FakeRelay, FakeSocket, type NetworkAccess } from './network.js'
import { randomRules } from './sync.js'
import { isMistake, World, type Run } from './world.js'

const IDS = Array.from({ length: 6 }, (_, i) => `d${i}`)

const describe = ({ id, data }: Snapshot<object>): string => JSON.stringify([id, Object.entries(data).sort()])

interface Tab {
  readonly db: Database
  readonly storage: FragileStorage
  readonly network: NetworkAccess
  readonly replicas: Map<string, SpaceReplica>
}

interface Device {
  readonly user: User
  readonly disk: MemoryStorage
  readonly now: () => number
  readonly tabs: Tab[]
}

interface User {
  readonly key: string
  readonly devices: Device[]
  invite?: string
  /** Public key. */
  seat?: string
  hasJoined?: boolean
  isRemoved?: boolean
  hasLeft?: boolean
  /** Something was asked that may not have been stored. */
  isUncertain?: boolean
  /** What their devices were told to be safe. */
  readonly own: Map<string, DocumentState>
  /** Values written after they were removed, on the device that removed them. */
  readonly secrets: Set<string>
}

/**
 * The public API of spaces: an owner with several devices invites people and removes them, changes roles and providers, and
 * erases the space in the end. Everyone edits, and anything can fail at any time.
 */
export async function simulateSpaces({ seed, fail, count }: Run): Promise<void> {
  const world = new World(seed, 0)
  const { random } = world
  vi.useFakeTimers({ now: world.now })
  const relays = new Map(
    Array.from({ length: 1 + random.int(3) }, (_, i) => [`wss://relay${i}.example.com`, new FakeRelay({ ...randomRules(random), vanishes: random.chance(0.5) })] as const),
  )
  const defaults = [...relays.keys()].slice(0, 1 + random.int(2))
  const isPublic = random.chance(0.35)
  const isLossy = random.chance(0.3)
  const publicKeys = new Map<string, string>()
  const publicKeyOf = (secretKey: Uint8Array): string => {
    const key = bytesToHex(secretKey)
    if (!publicKeys.has(key)) publicKeys.set(key, getPublicKey(secretKey))
    return publicKeys.get(key)!
  }

  const users: User[] = Array.from({ length: 4 }, (_, i) => {
    const user: User = { key: random.hex(64), devices: [], own: new Map(), secrets: new Set() }
    for (let n = 1 + random.int(i === 0 ? 3 : 2); n > 0; n--) {
      const skew = (random.int(600) - 300) * 1000
      user.devices.push({ user, disk: new MemoryStorage(), now: () => Date.now() + skew, tabs: [] })
    }
    return user
  })
  const [owner, ...guests] = users as [User, ...User[]]
  const visitor: User = { key: random.hex(64), devices: [], own: new Map(), secrets: new Set() }
  visitor.devices.push({ user: visitor, disk: new MemoryStorage(), now: () => Date.now(), tabs: [] })

  const openTab = async (device: Device, isOnline = random.chance(0.8), isReliable = false): Promise<Tab | undefined> => {
    const { disk, now, user } = device
    const storage = new FragileStorage(random, disk)
    storage.isReliable = isReliable
    const network: NetworkAccess = { isOnline, sockets: new Set() }
    const replicas = new Map<string, SpaceReplica>()
    let isOpen = false
    const opening = open(
      { app: 'test', providers: defaults, storage },
      {
        now,
        random: () => random.next(),
        webSocket: FakeSocket.to(relays, network, random),
        createKey: () => hexToBytes(isOpen ? random.hex(64) : user.key),
        createCodec: (secretKey) => world.dataCodec(publicKeyOf(secretKey)),
        createReplica: (options) => new Replica({ ...options, clock: new Clock(random.hex(16), now), maxEventsPerSecond: 4 }),
        createSpaceCodec: ({ public: isPublic, seat }) => world.spaceCodec(seat && publicKeyOf(seat), isPublic),
        createSpaceEventCodec: (owner, secretKey) => world.spaceEventCodec(owner, secretKey && publicKeyOf(secretKey)),
        createSpaceReplica: (options) => {
          const replica = new SpaceReplica({ ...options, clock: new Clock(random.hex(16), now), maxEventsPerSecond: 4 })
          replicas.set(options.spaceCodec.owner, replica)
          return replica
        },
      },
    )
    const db = await Promise.race([opening.catch(ignoreFullDisk), vi.advanceTimersByTimeAsync(1000).then(() => undefined)])
    if (!db) return undefined
    isOpen = true
    const tab = { db, storage, network, replicas }
    device.tabs.push(tab)
    count('tabs')
    return tab
  }

  const kill = (device: Device, tab: Tab) => {
    device.tabs.splice(device.tabs.indexOf(tab), 1)
    tab.storage.isDead = true
    tab.network.isOnline = false
    for (const socket of [...tab.network.sockets]) socket.cut({ isSilent: true })
    void tab.db.close()
    tab.storage.close()
    count('killed tabs')
  }

  const note = (error: unknown) => void (isMistake(error) && fail(String(error)))
  const quietly = (work: Promise<unknown>) => void work.catch(note)
  /** Tells whether it was done after that many seconds. */
  const soon = async (work: Promise<unknown>, seconds: number): Promise<boolean> => {
    let isDone = false
    const end = () => void (isDone = true)
    work.then(end, end)
    for (let i = 0; i < seconds && !isDone; i++) await vi.advanceTimersByTimeAsync(1000)
    return isDone
  }

  let first: Tab | undefined
  while (!first) first = await openTab(owner.devices[0]!, true, true)
  let created: Space | undefined
  await soon(first.db.spaces.create({ name: 'Space', public: isPublic }).then((space) => (created = space)), 5)
  if (!created) return fail('the space is not created')
  const { id } = created
  const address = created.address
  first.storage.isReliable = false

  const spaceIn = async ({ db }: Tab): Promise<Space | null> => db.spaces.get(id)
  const stateIn = ({ replicas }: Tab, doc: string) => replicas.get(id)?.state('c', doc)
  let lastValue = 0

  const edit = async (user: User, tab: Tab) => {
    const space = await spaceIn(tab)
    if (!space || (space.role !== 'owner' && space.role !== 'editor')) return
    const name = random.pick(IDS)
    const doc = space.collection('c').doc(name)
    const value = `<${++lastValue}>`
    const isThere = tab.replicas.get(id)!.get('c', name) !== null
    const choice = random.next()
    const saved = !isThere || choice < 0.3 ? doc.set({ a: value }) : choice < 0.85 ? doc.update({ [random.pick(['a', 'b', 'c'])]: value }) : doc.delete()
    const state = stateIn(tab, name)!
    count('edits')
    for (const { removedIn, guest } of removals) if (removedIn === tab && !isPublic) guest.secrets.add(value)
    quietly(saved.then(() => user.own.set(name, user.own.has(name) ? merge(user.own.get(name)!, state) : state)))
  }

  const unsure = new Set<string>()
  const emptied = new Set<FakeRelay>()
  const removals: { readonly removedIn: Tab; readonly guest: User }[] = []
  const manage = async (tab: Tab) => {
    const space = await spaceIn(tab)
    if (!space) return
    const guest = random.pick(guests)
    const choice = random.next()
    if (guest.invite === undefined) {
      const invite = await space.invite({ role: isPublic || random.chance(0.7) ? 'editor' : 'viewer' })
      // Another device may have invited them meanwhile.
      if (guest.invite !== undefined) return
      guest.invite = invite
      guest.seat = publicKeyOf(hexToBytes(decodeInvite(invite).seat))
      count('invites')
    } else if (choice < 0.35) {
      if (guest.isRemoved || !(await space.members.all()).some((member) => member.id === guest.seat)) return
      guest.isUncertain = true
      await space.members.remove(guest.seat!)
      guest.isRemoved = true
      removals.push({ removedIn: tab, guest })
      count('removals')
    } else if (choice < 0.6) {
      const member = (await space.members.all()).find((member) => member.id === guest.seat)
      if (isPublic || !member) return
      const role: Role = member.role === 'editor' ? 'viewer' : 'editor'
      await space.members.update(guest.seat!, { role, name: `guest ${random.int(9)}` })
      count('role changes')
    } else if (choice < 0.75) await space.rename(`Space ${random.int(100)}`)
    else {
      const chosen = [...relays.keys()].filter(() => random.chance(0.6))
      if (chosen.length === 0) return
      // If this is not stored, nobody may know that they were used.
      for (const url of chosen) unsure.add(url)
      await space.providers.set(chosen)
      for (const url of chosen) unsure.delete(url)
      count('choices of providers')
    }
  }
  const joinOrLeave = async (user: User, tab: Tab) => {
    if (user.invite !== undefined && !user.hasJoined && !user.hasLeft) {
      try {
        await tab.db.spaces.join(user.invite)
        user.hasJoined = true
        count('joins')
      } catch (error) {
        note(error)
        count(`failed: ${(error as { reason?: string }).reason ?? (error as Error).name}`)
      }
    } else if (user.hasJoined && random.chance(0.1)) {
      const space = await spaceIn(tab)
      if (!space) return
      user.isUncertain = true
      await space.leave({ force: true })
      user.hasLeft = true
      count('leaves')
    }
  }
  const visit = async (tab: Tab): Promise<string[]> => {
    const space = await tab.db.spaces.open(address!)
    return (await space.collection('c').all()).map(describe)
  }
  const checkSecrets = async () => {
    for (const { devices, secrets } of guests)
      if (secrets.size > 0)
        for (const { tabs } of devices)
          for (const tab of tabs) {
            const seen = JSON.stringify((tab.replicas.get(id)?.states('c') ?? []).map(({ fields }) => [...fields]))
            if ([...secrets].some((value) => seen.includes(value))) fail('a removed member reads what comes next')
          }
  }

  const all = [...users, ...(isPublic ? [visitor] : [])]
  for (let step = 0; step < 90; step++) {
    await vi.advanceTimersByTimeAsync(random.chance(0.1) ? random.int(60_000) : random.int(random.pick([20, 300, 3000])))
    await checkSecrets()
    const user = random.chance(0.4) ? owner : random.pick(all)
    const device = random.pick(user.devices)
    const tab = device.tabs.length > 0 ? random.pick(device.tabs) : undefined
    const choice = random.next()
    if (!tab || (choice < 0.05 && device.tabs.length < 2)) await openTab(device)
    else if (choice < 0.13) kill(device, tab)
    else if (choice < 0.2) {
      tab.network.isOnline = !tab.network.isOnline
      if (!tab.network.isOnline) for (const socket of [...tab.network.sockets]) socket.cut({ isSilent: random.chance(0.4) })
    } else if (choice < 0.27) {
      const relay = random.pick([...relays.values()])
      if (relay.isUp) relay.stop()
      else {
        if (isLossy && random.chance(0.3)) {
          relay.events.clear()
          emptied.add(relay)
        }
        relay.isUp = true
      }
    } else if (user === visitor) quietly(visit(tab).then(() => count('visits')))
    else if (choice < 0.55) quietly(user === owner ? manage(tab) : joinOrLeave(user, tab))
    else for (let i = 1 + random.int(2); i > 0; i--) quietly(edit(user, tab))
  }

  const recover = async () => {
    for (const relay of relays.values()) relay.isUp = true
    for (const user of all)
      for (const device of user.devices) {
        for (const tab of [...device.tabs]) if (!tab.network.isOnline) kill(device, tab)
        for (const { storage } of device.tabs) storage.isReliable = true
        while (device.tabs.length === 0) await openTab(device, true, true)
      }
    await vi.advanceTimersByTimeAsync(400_000)
  }
  await recover()
  for (const guest of guests) {
    if (guest.invite === undefined || guest.hasJoined || guest.hasLeft) continue
    const work = joinOrLeave(guest, guest.devices[0]!.tabs[0]!)
    if (!(await soon(work, 60))) fail('joining does not end')
    if (guest.hasJoined || guest.isRemoved || guest.isUncertain) continue
    const members = await (await spaceIn(owner.devices[0]!.tabs[0]!))?.members.all()
    // When a relay loses everything, seats that nobody can vouch for stay out.
    if (isLossy && members?.every((member) => member.id !== guest.seat)) count('lost invites')
    else fail('an invite does not work')
  }
  // Seats that left are cleaned at most every 5 minutes.
  await vi.advanceTimersByTimeAsync(700_000)
  const { signed } = world
  await vi.advanceTimersByTimeAsync(120_000)
  if (world.signed !== signed) fail('never settles')
  await checkSecrets()

  const tabsOf = ({ devices }: User) => devices.flatMap(({ tabs }) => tabs)
  const ownerTabs = tabsOf(owner)
  const spaces = await Promise.all(ownerTabs.map(spaceIn))
  if (spaces.some((space) => !space)) return fail('the owner lost the space')
  const space = spaces[0]!
  const members = await space.members.all()
  for (const { seat, hasJoined, hasLeft, isUncertain } of guests)
    for (const other of spaces) {
      const member = (await other!.members.all()).find(({ id }) => id === seat)
      if (member && !hasLeft && !isUncertain && member.hasJoined !== (hasJoined ?? false)) fail('the owner is wrong about who joined')
    }
  const roles = new Map(members.map((member) => [member.id, member.role]))
  for (const other of spaces) if (!isSameList((await other!.members.all()).map(({ id, role }) => id + role), members.map(({ id, role }) => id + role))) fail('the devices of the owner differ')
  const providers = space.providers.get()

  const present: { user: User; tab: Tab; role: string }[] = []
  for (const user of users)
    for (const tab of tabsOf(user)) {
      const found = await spaceIn(tab)
      const { pending } = tab.db.status.get()
      if (pending > 0) fail(`changes stay pending`)
      if (user !== owner && (!user.hasJoined || user.hasLeft)) {
        if (found && !user.isUncertain) fail('a space stays after leaving')
        continue
      }
      if (!found) {
        if (!user.isUncertain) fail('a member lost the space')
        continue
      }
      const role = user === owner ? 'owner' : (roles.get(user.seat!) ?? null)
      if (user.isRemoved && role !== null) fail('a removed member is back')
      if (found.role !== role) fail('someone has another role')
      if (found.state !== (role === null ? 'removed' : 'open')) fail('a space has a wrong state')
      if (role === null) continue
      if (found.name !== space.name) fail('someone sees another name')
      if (!isSameList(found.providers.get(), providers)) fail('someone uses other providers')
      if (!found.status.get().providers.every(({ state }) => state === 'connected')) fail('a relay is not connected')
      present.push({ user, tab, role })
    }

  const isSameEverywhere = (name: string, state: DocumentState | undefined) =>
    present.every(({ tab }) => {
      const other = stateIn(tab, name)
      return state && other ? isSame(state, other) : (state ?? other) === undefined || !exists((state ?? other)!)
    })
  for (const name of IDS) {
    const state = stateIn(ownerTabs[0]!, name)
    if (!isSameEverywhere(name, state)) {
      fail('members differ')
      continue
    }
    for (const { user, role } of present) {
      if (role === 'viewer' || !user.own.has(name)) continue
      if (!state || !covers(state, user.own.get(name)!)) fail('lost edit')
    }
    if (!state) continue
    const { contentKeys } = ownerTabs[0]!.replicas.get(id)!.info!
    const editors = [...roles].filter(([, role]) => role !== 'viewer').map(([seat]) => seat)
    for (const url of providers) {
      const states = [...relays.get(url as `wss://relay${number}.example.com`)!.events.values()].flatMap((event) => {
        if (event.kind !== SPACE_KIND || event.tags[0]![1] !== `c/${name}` || !editors.includes(event.pubkey)) return []
        const opened = world.spaceCodec(undefined, isPublic).open(event, contentKeys)
        return opened.status === 'ok' ? [opened.state] : []
      })
      const stored = mergeAll(states)
      if (!stored || !isSame(stored, state)) fail('a relay is not up to date')
    }
  }
  const removed = new Set(guests.filter(({ isRemoved, seat }) => isRemoved && !roles.has(seat!)).map(({ seat }) => seat))
  for (const url of providers) {
    const relay = relays.get(url as `wss://relay${number}.example.com`)!
    // If it lost the list after it was cleaned, late members gave it back what they had.
    if (!emptied.has(relay) && [...relay.events.values()].some(({ kind, pubkey }) => kind === SPACE_KIND && removed.has(pubkey))) fail('a relay still has what a removed member sent')
  }

  const content = async (from: Space) => (await from.collection('c').all()).map(describe)
  if (isPublic) {
    const seen: string[][] = []
    if (!(await soon(visit(visitor.devices[0]!.tabs[0]!).then((docs) => seen.push(docs)), 60))) fail('a visit does not end')
    if (JSON.stringify(seen[0]) !== JSON.stringify(await content(space))) fail('a visitor reads something else')
  }

  const before = await content(space)
  const offline = [...relays.values()].filter(() => random.chance(0.3))
  for (const relay of offline) relay.stop()
  const late = present.filter(({ user }) => user !== owner && random.chance(0.3)).map(({ tab }) => tab)
  for (const tab of late) {
    tab.network.isOnline = false
    for (const socket of [...tab.network.sockets]) socket.cut()
  }
  if (!(await soon(space.erase().then(({ waiting }) => count('unfinished erasures', waiting.length > 0 ? 1 : 0)), 300))) fail('the erasure does not end')
  if (random.chance(0.5)) kill(owner.devices.find(({ tabs }) => tabs.includes(ownerTabs[0]!))!, ownerTabs[0]!)
  for (const tab of late) tab.network.isOnline = true
  await recover()
  await vi.advanceTimersByTimeAsync(700_000)
  for (const tab of tabsOf(owner)) if (await spaceIn(tab)) fail('an erased space stays with its owner')
  for (const [url, { events }] of relays) if (!unsure.has(url) && [...events.values()].some(({ kind }) => kind === SPACE_KIND)) fail('a relay still has the space')
  for (const { user, tab } of present) {
    if (user === owner) continue
    const found = await spaceIn(tab)
    if (found?.state !== 'closed') fail('a member does not know that the space is closed')
    else if (JSON.stringify(await content(found)) !== JSON.stringify(before)) fail('a member lost their copy')
  }

  for (const user of all) for (const { db } of tabsOf(user)) void db.close()
  await vi.advanceTimersByTimeAsync(60_000)
  if (vi.getTimerCount() > 0) fail('something is still running')
  vi.useRealTimers()
}
