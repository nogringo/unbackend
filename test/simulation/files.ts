import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { vi } from 'vitest'
import { open, type Database } from '../../src/database.js'
import { FileUnavailableError } from '../../src/errors.js'
import type { FileValue } from '../../src/file.js'
import { Replica } from '../../src/replica.js'
import { Clock } from '../../src/stamp.js'
import { MemoryStorage } from '../../src/storage.js'
import { FragileStorage, ignoreFullDisk, isSameList } from './database.js'
import { FakeFileServer, fetchFrom, type FileServerRules } from './file-server.js'
import { FakeRelay, FakeSocket, type NetworkAccess } from './network.js'
import { isMistake, World, type Random, type Run } from './world.js'

const IDS = Array.from({ length: 6 }, (_, i) => `d${i}`)
const RELAY = 'wss://relay.example.com'
const DAY = 24 * 60 * 60_000
const MAX_SIZE = 60

interface Tab {
  readonly db: Database
  readonly storage: FragileStorage
  readonly network: NetworkAccess
  readonly locks: Set<string>
}

interface Device {
  readonly disk: MemoryStorage
  readonly locks: Set<string>
  readonly now: () => number
  readonly tabs: Tab[]
}

const randomFileRules = (random: Random): FileServerRules => ({
  isPrivate: random.chance(0.2),
  failsOnHead: random.chance(0.3),
  failsForStrangers: random.chance(0.2),
  corrupts: random.chance(0.3) ? 0.3 : 0,
  losesAnswers: random.chance(0.4) ? 0.3 : 0,
  ...(random.chance(0.3) && { maxRate: 3 + random.int(5), saysRetryAfter: random.chance(0.5) }),
  ...(random.chance(0.2) && { maxSize: MAX_SIZE }),
})

/**
 * Files that documents start and stop using on several devices, while servers fail, lose everything, lie, or get replaced, and
 * while weeks go by. In the end, every file that a document uses is where it has to be, and nothing else is left.
 */
export async function simulateFiles({ seed, fail, count }: Run): Promise<void> {
  const world = new World(seed, 0)
  const { random } = world
  vi.useFakeTimers({ now: world.now })
  const relays = new Map([[RELAY, new FakeRelay({})]])
  const relay = relays.get(RELAY)!
  const servers = new Map(
    Array.from({ length: 1 + random.int(4) }, (_, i) => {
      const url = `https://files${i}.example.com`
      return [url, new FakeFileServer(url, randomFileRules(random), () => random.next())] as const
    }),
  )
  const defaults = [RELAY, ...[...servers.keys()].slice(0, 1 + random.int(2))]
  const key = random.hex(64)
  const isLossy = random.chance(0.3)
  const hasLongBreaks = random.chance(0.4)
  const cacheSize = random.pick([undefined, 150])
  /** By hash. */
  const contents = new Map<string, string>()
  /** Servers that were not always in the list: what was deleted meanwhile stays there. */
  const former = new Set([...servers.keys()].filter((url) => !defaults.includes(url)))

  const devices: Device[] = Array.from({ length: 1 + random.int(3) }, () => {
    const skew = (random.int(100) - 50) * 1000
    return { disk: new MemoryStorage(), locks: new Set(), now: () => Date.now() + skew, tabs: [] }
  })

  const openTab = async (device: Device, isOnline = random.chance(0.8)): Promise<Tab | undefined> => {
    const { disk, now } = device
    const storage = new FragileStorage(random, disk)
    const network: NetworkAccess = { isOnline, sockets: new Set() }
    const locks = new Set<string>()
    const lock = async (name: string, work: () => Promise<void>) => {
      if (device.tabs.some((tab) => tab.locks.has(name)) || locks.has(name)) return void count('locked files')
      locks.add(name)
      await work().finally(() => locks.delete(name))
    }
    const opening = open(
      { app: 'test', providers: defaults, storage },
      {
        now,
        lock,
        ...(cacheSize !== undefined && { cacheSize }),
        random: () => random.next(),
        webSocket: FakeSocket.to(relays, network, random),
        fetch: fetchFrom(servers, network, random),
        createKey: () => hexToBytes(key),
        createCodec: (secretKey) => world.dataCodec(bytesToHex(secretKey)),
        createReplica: (options) => new Replica({ ...options, clock: new Clock(random.hex(16), now), maxEventsPerSecond: 100 }),
      },
    )
    const db = await Promise.race([opening.catch(ignoreFullDisk), vi.advanceTimersByTimeAsync(1000).then(() => undefined)])
    if (!db) return undefined
    const tab = { db, storage, network, locks }
    device.tabs.push(tab)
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

  const filesOf = async (db: Database): Promise<FileValue[]> => {
    const documents = await db.collection<{ file?: FileValue; more?: FileValue[] }>('c').all()
    return documents.flatMap(({ data }) => [...(data.file ? [data.file] : []), ...(data.more ?? [])])
  }
  const isThere = (server: FakeFileServer, file: FileValue) => server.files.has(file.$file.sha256 as string)

  const add = async ({ db }: Tab): Promise<FileValue | undefined> => {
    const isPublic = random.chance(0.3)
    const content = isPublic && random.chance(0.3) ? 'the same' : random.hex(10 + random.int(80))
    try {
      const file = await db.files.add(new Blob([content]), { public: isPublic })
      contents.set(file.$file.sha256 as string, content)
      count('files')
      return file
    } catch (error) {
      if (isMistake(error)) fail(String(error))
      count('files that could not be added')
      return undefined
    }
  }
  const change = async (tab: Tab) => {
    const doc = tab.db.collection<{ file?: FileValue | undefined; more?: FileValue[] }>('c').doc(random.pick(IDS))
    const choice = random.next()
    const known = await filesOf(tab.db)
    const file = known.length > 0 && choice > 0.6 && choice < 0.75 ? random.pick(known) : choice < 0.7 ? await add(tab) : undefined
    if (file) await (random.chance(0.7) ? doc.set({ file }) : doc.set({ more: [file, ...known.slice(0, random.int(2))] }))
    else if (choice > 0.75 && (await doc.get())) await (random.chance(0.5) ? doc.delete() : doc.update({ file: undefined }))
  }
  const read = async ({ db }: Tab) => {
    const files = await filesOf(db)
    if (files.length === 0) return
    const file = random.pick(files)
    try {
      const content = await (await db.files.get(file)).text()
      count('files read')
      if (content !== contents.get(file.$file.sha256 as string)) fail('a file has another content')
    } catch (error) {
      if (error instanceof FileUnavailableError) count('files that could not be read')
    }
  }
  /** Tells whether it was done after that many seconds. */
  const soon = async (work: Promise<unknown>, seconds: number): Promise<boolean> => {
    let isDone = false
    const end = () => void (isDone = true)
    work.then(end, end)
    for (let i = 0; i < seconds && !isDone; i++) await vi.advanceTimersByTimeAsync(1000)
    return isDone
  }
  const quietly = (work: Promise<unknown>) => void work.catch((error) => isMistake(error) && fail(String(error)))
  const sleep = (days: number) => void vi.setSystemTime(Date.now() + days * DAY)

  for (let step = 0; step < 50; step++) {
    await vi.advanceTimersByTimeAsync(random.int(random.pick([300, 3000, 60_000])))
    const device = random.pick(devices)
    const tab = device.tabs.length > 0 ? random.pick(device.tabs) : undefined
    const choice = random.next()
    if (!tab || (choice < 0.06 && device.tabs.length < 2)) await openTab(device)
    else if (choice < 0.45) quietly(change(tab))
    else if (choice < 0.6) quietly(read(tab))
    else if (choice < 0.68) kill(device, tab)
    else if (choice < 0.76) {
      tab.network.isOnline = !tab.network.isOnline
      if (!tab.network.isOnline) for (const socket of [...tab.network.sockets]) socket.cut({ isSilent: random.chance(0.4) })
    } else if (choice < 0.8) {
      if (relay.isUp) relay.stop()
      else relay.isUp = true
    } else if (choice < 0.9) {
      const server = random.pick([...servers.values()])
      server.isUp = !server.isUp
      if (server.isUp && isLossy && random.chance(0.4)) {
        server.files.clear()
        count('servers that lost everything')
      }
    } else if (choice < 0.94) {
      const chosen = [...servers.keys()].filter(() => random.chance(0.6))
      quietly(tab.db.providers.set([RELAY, ...chosen]).then(() => count('choices of servers')))
      const members = chosen.length > 0 ? chosen : defaults
      for (const url of servers.keys()) if (!members.includes(url)) former.add(url)
    } else {
      sleep(hasLongBreaks && random.chance(0.4) ? 31 : random.pick([0.1, 4]))
      count('breaks')
    }
  }

  relay.isUp = true
  for (const server of servers.values()) {
    server.isUp = true
    server.rules = { ...server.rules, corrupts: 0 }
  }
  for (const device of devices) {
    for (const tab of [...device.tabs]) if (!tab.network.isOnline) kill(device, tab)
    for (const { storage } of device.tabs) storage.isReliable = true
    while (device.tabs.length === 0) {
      const tab = await openTab(device, true)
      if (tab) tab.storage.isReliable = true
    }
  }
  const tabs = devices.flatMap((device) => device.tabs)
  /** Files are looked at every hour, and checked every 3 days. */
  const settle = async (days: number) => {
    await vi.advanceTimersByTimeAsync(400_000)
    sleep(days)
    await vi.advanceTimersByTimeAsync(65 * 60_000)
  }
  await settle(4)
  for (const { db } of tabs)
    for (const { url, state } of db.status.get().providers) if (state === 'offline' && servers.get(url)?.rules.maxRate === undefined) fail('a server is not connected')

  const { db } = tabs[0]!
  const members = db.providers.get().filter((url) => url !== RELAY).map((url) => servers.get(url)!)
  const used = await filesOf(db)
  count('files in use', used.length)
  const hashesOf = (files: FileValue[]) => files.map(({ $file }) => $file.sha256 as string)
  for (const other of tabs) if (!isSameList(hashesOf(await filesOf(other.db)), hashesOf(used))) fail('devices differ')
  const isRefused = ({ rules }: FakeFileServer, file: FileValue) => (rules.maxSize ?? Infinity) < contents.get(file.$file.sha256 as string)!.length + (file.$file.key ? 16 : 0)
  const lost = new Set<string>()
  for (const file of used) {
    const hash = file.$file.sha256 as string
    const disks = await Promise.all(devices.map(({ disk }) => disk.readBlob(`blob:${hash}`)))
    const isOnDisk = disks.some((blob) => blob !== undefined)
    if (!isOnDisk && ![...servers.values()].some((server) => isThere(server, file))) {
      lost.add(hash)
      count('lost files')
      if (!isLossy && !hasLongBreaks) fail('a file is lost')
      continue
    }
    for (const server of members) if (!isThere(server, file) && !isRefused(server, file)) fail('a server lacks a file')
    const isShared = [...servers.values()].some((server) => isThere(server, file))
    const reading = Promise.all(
      (isShared ? tabs : []).map(async ({ db }) => {
        const content = await (await db.files.get(file)).text()
        if (content !== contents.get(hash)) fail('a file has another content')
      }),
    )
    if (!(await soon(reading.catch(() => fail('a file does not open')), 300))) fail('a file is slow to open')
  }
  for (const { db } of tabs) {
    const { pending } = db.status.get()
    const isHeld = used.every((file) => lost.has(file.$file.sha256 as string) || members.some((server) => !isRefused(server, file)))
    if (pending > 0 && isHeld) fail('files stay pending')
  }

  for (const id of IDS.slice(0, 3)) await soon(db.collection('c').doc(id).delete(), 5)
  await settle(31)
  await settle(1)
  const left = new Set((await filesOf(db)).map(({ $file }) => $file.sha256 as string))
  for (const server of members) {
    if (former.has(server.url)) continue
    for (const hash of server.files.keys()) if (!left.has(hash)) fail('a server keeps an unused file')
  }
  for (const { disk } of devices)
    for (const name of (await disk.read()).keys()) {
      const [kind, hash] = name.split(':') as [string, string]
      if ((kind === 'file' || kind === 'unused') && (kind === 'unused' || !left.has(hash))) fail(`a device keeps the ${kind} entry of an unused file`)
    }
  for (const hash of left) if (!isLossy && !hasLongBreaks && members.some(({ files, rules }) => !files.has(hash) && !rules.maxSize)) fail('a server lacks a file after a month')

  let report: Awaited<ReturnType<Database['account']['erase']>> | undefined
  await soon(db.account.erase().then((result) => (report = result)), 600)
  if (report?.waiting.length !== 0) fail('the erasure does not end')
  for (const { files } of servers.values()) for (const hash of files.keys()) if (left.has(hash)) fail('a file is still there after an erasure')

  for (const { db } of tabs) void db.close()
  await vi.advanceTimersByTimeAsync(60_000)
  if (vi.getTimerCount() > 0) fail('something is still running')
  vi.useRealTimers()
}
