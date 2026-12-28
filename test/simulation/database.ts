import { hexToBytes } from '@noble/hashes/utils.js'
import { vi } from 'vitest'
import { open, type Database } from '../../src/database.js'
import { DATA_KIND } from '../../src/nostr.js'
import { Replica, type StoredDocument } from '../../src/replica.js'
import { Clock } from '../../src/stamp.js'
import { covers, isSame, merge, parseState, pathOf, type DocumentState } from '../../src/state.js'
import { MemoryStorage, type Changes, type Entries } from '../../src/storage.js'
import { FakeRelay, FakeSocket, type NetworkAccess } from './network.js'
import { randomRules } from './sync.js'
import { isMistake, World, type Random, type Run } from './world.js'

const AUTHOR = 'a'.repeat(64)
const IDS = Array.from({ length: 12 }, (_, i) => `d${i}`)
const FIELDS = ['a', 'b', 'c']

const DISK_FULL = 'the disk is full'
/** The app can only try again after that. Anything else would happen again each time. */
export const ignoreFullDisk = (error: Error): undefined => {
  if (error.message !== DISK_FULL) throw error
}

/** Slow, full from time to time, and cut off when its tab is killed. */
export class FragileStorage extends MemoryStorage {
  isDead = false
  isReliable = false

  constructor(
    private readonly random: Random,
    sameAs?: MemoryStorage,
  ) {
    super(sameAs)
  }

  override async read(keys?: readonly string[]): Promise<Entries> {
    await this.#wait()
    return super.read(keys)
  }

  override async readBlob(key: string): Promise<Uint8Array | undefined> {
    await this.#wait()
    return super.readBlob(key)
  }

  override async update(keys: readonly string[], change: (current: Entries) => Changes): Promise<void> {
    await this.#wait()
    if (!this.isReliable && this.random.chance(0.03)) throw new Error(DISK_FULL)
    await super.update(keys, change)
    await this.#wait()
  }

  #wait(): Promise<void> {
    return new Promise((resolve) => setTimeout(() => !this.isDead && resolve(), this.random.int(60)))
  }
}

export const isSameList = (a: readonly string[], b: readonly string[]) => [...a].sort().join() === [...b].sort().join()

interface Tab {
  readonly db: Database
  readonly replica: Replica
  readonly storage: FragileStorage
  readonly network: NetworkAccess
  readonly shown: { content: string }
}

interface Device {
  /** Stands for the disk. */
  readonly disk: MemoryStorage
  readonly now: () => number
  readonly tabs: Tab[]
}

/**
 * The public API: devices with several tabs that share a storage, and that can be killed at any time, while the user changes
 * providers. Once a device says that everything is safe, it can be lost for good, and so can the providers that it does not use.
 */
export async function simulateDatabase({ seed, fail, count }: Run): Promise<void> {
  const world = new World(seed, 0)
  const { random } = world
  vi.useFakeTimers({ now: world.now })
  const relays = new Map(Array.from({ length: 1 + random.int(4) }, (_, i) => [`wss://relay${i}.example.com`, new FakeRelay(randomRules(random))] as const))
  const defaults = [...relays.keys()].slice(0, 1 + random.int(2))
  const isLossy = random.chance(0.4)
  const devices: Device[] = Array.from({ length: 1 + random.int(4) }, () => {
    const skew = (random.int(1200) - 600) * 1000
    return { disk: new MemoryStorage(), now: () => Date.now() + skew, tabs: [] }
  })
  /** What the app was told to be safe. */
  const expected = new Map<string, DocumentState>()

  const openTab = async ({ disk, now, tabs }: Device, isOnline = random.chance(0.8)) => {
    const storage = new FragileStorage(random, disk)
    const network: NetworkAccess = { isOnline, sockets: new Set() }
    let replica!: Replica
    const opening = open(
      { app: 'test', providers: defaults, storage },
      {
        now,
        random: () => random.next(),
        webSocket: FakeSocket.to(relays, network, random),
        createKey: () => hexToBytes(random.hex(64)),
        createCodec: () => world.dataCodec(AUTHOR),
        createReplica: (options) => (replica = new Replica({ ...options, clock: new Clock(random.hex(16), now), maxEventsPerSecond: 4 })),
      },
    )
    const db = await Promise.race([opening.catch(ignoreFullDisk), vi.advanceTimersByTimeAsync(1000).then(() => undefined)])
    if (!db) return
    const shown = { content: '' }
    db.collection('c').watch((all) => (shown.content = JSON.stringify(all)))
    const tab = { db, replica, storage, network, shown }
    tabs.push(tab)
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

  const edit = ({ db, replica }: Tab) => {
    const id = random.pick(IDS)
    const doc = db.collection('c').doc(id)
    const choice = random.next()
    const isThere = replica.get('c', id) !== null
    let saved: Promise<void>
    if (!isThere || choice < 0.3) saved = doc.set({ [random.pick(FIELDS)]: random.int(9), b: random.int(9) })
    else if (choice < 0.85) saved = doc.update({ [random.pick(FIELDS)]: random.chance(0.1) ? undefined : random.int(9) })
    else saved = doc.delete()
    const state = replica.state('c', id)!
    count('edits')
    saved.then(
      () => expected.set(id, expected.has(id) ? merge(expected.get(id)!, state) : state),
      (error) => (isMistake(error) ? fail(String(error)) : count('refused edits')),
    )
  }

  /** Providers that a lost device relied on, and those that closed for good. */
  const trusted = new Set<string>(defaults)
  const retired = new Set<string>()
  const chooseProviders = async ({ db }: Tab) => {
    const chosen = [...relays.keys()].filter((url) => !retired.has(url) && random.chance(0.5))
    await db.providers.set(chosen).then(() => count('choices of providers'), () => {})
  }

  const lose = async (device: Device, tab: Tab) => {
    const { db } = tab
    if (random.chance(0.4)) void chooseProviders(tab)
    for (let i = random.int(20); i > 0 && db.status.get().pending > 0; i--) await vi.advanceTimersByTimeAsync(3000)
    if (db.status.get().pending > 0) return
    await vi.advanceTimersByTimeAsync(3000)
    if (db.status.get().pending > 0 || !device.tabs.includes(tab)) return
    kill(device, tab)
    devices.splice(devices.indexOf(device), 1)
    count('lost devices')
    for (const url of db.providers.get()) trusted.add(url)
    for (const [url, relay] of relays) {
      if (trusted.has(url) || random.chance(0.5)) continue
      relay.stop()
      relay.events.clear()
      retired.add(url)
      count('closed providers')
    }
  }

  for (let step = 0; step < 60; step++) {
    await vi.advanceTimersByTimeAsync(random.chance(0.1) ? random.int(60_000) : random.int(random.pick([20, 300, 3000])))
    const device = random.pick(devices)
    const tab = device.tabs.length > 0 ? random.pick(device.tabs) : undefined
    const choice = random.next()
    if (!tab || (choice < 0.08 && device.tabs.length < 3)) await openTab(device)
    else if (choice < 0.55) for (let i = 1 + random.int(3); i > 0; i--) edit(tab)
    else if (choice < 0.65) kill(device, tab)
    else if (choice < 0.75) {
      tab.network.isOnline = !tab.network.isOnline
      if (!tab.network.isOnline) for (const socket of [...tab.network.sockets]) socket.cut({ isSilent: random.chance(0.4) })
    } else if (choice < 0.88) {
      const [url, relay] = random.pick([...relays])
      if (retired.has(url)) continue
      if (relay.isUp) relay.stop()
      else {
        if (isLossy && random.chance(0.3)) relay.events.clear()
        relay.isUp = true
      }
    } else if (choice < 0.91) {
      void chooseProviders(tab)
    } else if (!isLossy && devices.length > 1 && device.tabs.length === 1) await lose(device, tab)
  }

  for (const [url, relay] of relays) relay.isUp = !retired.has(url)
  for (const device of devices) {
    for (const tab of [...device.tabs]) if (!tab.network.isOnline) kill(device, tab)
    for (const { storage } of device.tabs) storage.isReliable = true
    while (device.tabs.length === 0) {
      const tab = await openTab(device, true)
      if (tab) tab.storage.isReliable = true
    }
  }
  if (retired.size > 0) {
    await vi.advanceTimersByTimeAsync(60_000)
    await Promise.race([devices[0]!.tabs[0]!.db.providers.set([...trusted].filter((url) => !retired.has(url))), vi.advanceTimersByTimeAsync(1000)])
  }
  await vi.advanceTimersByTimeAsync(400_000)
  const { signed } = world
  await vi.advanceTimersByTimeAsync(120_000)
  if (world.signed !== signed) fail('never settles')

  const tabs = devices.flatMap((device) => device.tabs)
  const members = tabs[0]!.db.providers.get()
  if (!tabs.every(({ db }) => isSameList(db.providers.get(), members))) fail('devices use different providers')
  if (!tabs.every(({ db }) => db.status.get().providers.every(({ state }) => state === 'connected'))) fail('a relay is not connected')
  if (!tabs.every(({ db }) => db.status.get().pending === 0)) fail('changes stay pending')
  for (const { db, shown } of tabs) if (shown.content !== JSON.stringify(await db.collection('c').all())) fail('a watcher shows something else')

  for (const [id, state] of expected) {
    const states = tabs.map(({ replica }) => replica.state('c', id))
    const first = states[0]
    if (!first || !states.every((other) => other && isSame(other, first))) {
      fail('tabs differ')
      continue
    }
    if (!covers(first, state)) fail('lost edit')
    for (const url of members) {
      const { events } = relays.get(url as `wss://relay${number}.example.com`)!
      const event = events.get(`${DATA_KIND}:${AUTHOR}:${pathOf('c', id)}`)
      if (!event || !isSame(parseState(event.content) as DocumentState, first)) fail('a relay is not up to date')
    }
    for (const { disk } of devices) {
      const entry = (await disk.read([`document:c/${id}`])).get(`document:c/${id}`) as StoredDocument | undefined
      if (!entry || !isSame(parseState(entry.state) as DocumentState, first)) fail('a disk is not up to date')
    }
  }
  for (const { db } of tabs) void db.close()
  await vi.advanceTimersByTimeAsync(1000)
  if (vi.getTimerCount() > 0 && tabs.length === 0) fail('something is still running')
  vi.useRealTimers()
}
