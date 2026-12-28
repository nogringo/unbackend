import { bytesToHex } from '@noble/hashes/utils.js'
import { generateSecretKey } from 'nostr-tools/pure'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { open as openDatabase, type Database, type Environment, type OpenOptions } from '../src/database.js'
import { eraseFilesFrom } from '../src/erasure.js'
import { KEEP_UNUSED } from '../src/files.js'
import { dataCodec } from '../src/codec.js'
import { FileTooLargeError, FileUnavailableError, NoFileServerError, PendingChangesError } from '../src/errors.js'
import type { FileValue } from '../src/file.js'
import { MemoryStorage } from '../src/storage.js'
import type { Changes, Entries } from '../src/storage.js'
import { createSigner } from './signer.js'
import { FakeFileServer, fetchFrom, type FileServerRules } from './simulation/file-server.js'
import { FakeRelay, FakeSocket, type NetworkAccess } from './simulation/network.js'
import { Random } from './simulation/world.js'

const [RELAY, A, B, C] = ['wss://relay.example.com', 'https://a.example.com', 'https://b.example.com', 'https://c.example.com'] as const
const PROVIDERS = [RELAY, A, B]
const DAY = 24 * 60 * 60
const random = new Random(1)
let relays: Map<string, FakeRelay>
let servers: Map<string, FakeFileServer>
const opened = new Set<Database>()

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 })
  relays = new Map([[RELAY, new FakeRelay({})]])
  servers = new Map()
  for (const url of [A, B, C]) setRules(url, {})
})
afterEach(() => {
  for (const db of opened) void db.close()
  opened.clear()
  vi.useRealTimers()
})

const setRules = (url: string, rules: FileServerRules) => void servers.set(url, new FakeFileServer(url, { checksSignatures: true, ...rules }))
const server = (url: string) => servers.get(url)!
const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000)
const online = (): NetworkAccess => ({ isOnline: true, sockets: new Set() })
const uploads = (url: string) => server(url).requests.filter((request) => request.startsWith('PUT')).length

async function open(options: Partial<OpenOptions> = {}, network = online(), environment: Environment = {}): Promise<Database> {
  const db = await openDatabase(
    { app: 'com.example.notes', providers: PROVIDERS, storage: new MemoryStorage(), ...options },
    { webSocket: FakeSocket.to(relays, network, random, 100), fetch: fetchFrom(servers, network, random, 100), random: () => random.next(), ...environment },
  )
  opened.add(db)
  return db
}

/** With its key, but nothing else. */
async function openAnother(db: Database, options: Partial<OpenOptions> = {}, network = online()): Promise<Database> {
  const other = await open(options, network)
  await other.account.restore(await db.account.recoveryCode())
  return other
}

const picture = (content = 'a picture', name = 'cat.png', type = 'image/png') => new File([content], name, { type })
const textOf = async (db: Database, value: FileValue) => (await db.files.get(value)).text()
const attach = async (db: Database, id: string, file: Blob = picture(), options?: { public: boolean }): Promise<FileValue> => {
  const photo = await db.files.add(file, options)
  await db.collection('notes').doc(id).set({ photo })
  return photo
}
const photoOf = async (db: Database, id: string) => (await db.collection<{ photo: FileValue }>('notes').doc(id).get())!.data.photo

async function settle<T>(promise: Promise<T>, seconds = 120): Promise<T> {
  let isDone = false
  promise.then(() => (isDone = true), () => (isDone = true))
  for (let i = 0; i < seconds * 10 && !isDone; i++) await wait(0.1)
  if (!isDone) throw new Error('It takes too long')
  return promise
}
/** Lets the time pass while the app is closed. */
async function reopenAfter(seconds: number, db: Database, disk: MemoryStorage, options: Partial<OpenOptions> = {}): Promise<Database> {
  await db.close()
  vi.setSystemTime(Date.now() + seconds * 1000)
  return open({ storage: new MemoryStorage(disk), ...options })
}

describe('a file', () => {
  test('goes to every file server, encrypted, and to the other devices', async () => {
    const phone = await open()
    const laptop = await openAnother(phone)
    const photo = await attach(phone, 'n1')
    expect(phone.status.get().pending).toBe(2)
    await wait(20)
    expect(phone.status.get()).toEqual({ pending: 0, connection: 'online', providers: PROVIDERS.map((url) => ({ url, state: 'connected' })), needsSigner: false })
    for (const url of [A, B]) {
      expect([...server(url).files.values()].map(({ type }) => type)).toEqual(['application/octet-stream'])
      expect(Buffer.from([...server(url).files.values()][0]!.blob).toString()).not.toContain('picture')
    }
    const received = await photoOf(laptop, 'n1')
    expect(received).toEqual(photo)
    const file = await settle(laptop.files.get(received))
    expect(file.type).toBe('image/png')
    expect(await file.text()).toBe('a picture')
    expect(received.$file).toMatchObject({ name: 'cat.png', size: 9 })
  })

  test('works offline, survives a restart, and is sent later', async () => {
    const disk = new MemoryStorage()
    const network = { ...online(), isOnline: false }
    const first = await open({ storage: new MemoryStorage(disk) }, network)
    const photo = await attach(first, 'n1')
    await wait(20)
    expect(await textOf(first, photo)).toBe('a picture')
    expect(first.status.get().providers).toContainEqual({ url: A, state: 'offline', reason: 'the connection failed' })
    await first.close()
    const second = await open({ storage: new MemoryStorage(disk) }, network)
    expect(await textOf(second, photo)).toBe('a picture')
    expect(second.status.get().pending).toBe(2)
    await expect(second.account.signOut()).rejects.toThrow(PendingChangesError)
    network.isOnline = true
    await wait(60)
    expect(second.status.get().pending).toBe(0)
    expect([server(A).files.size, server(B).files.size]).toEqual([1, 1])
  })

  test('is only sent once a document uses it', async () => {
    const db = await open()
    const photo = await db.files.add(picture())
    await wait(20)
    expect([uploads(A), db.status.get().pending]).toEqual([0, 0])
    await db.collection('notes').add({ photos: [{ image: photo }] })
    await wait(20)
    expect(uploads(A)).toBe(1)
  })

  test('that is still on its way is waited for, unless nobody can be reached', async () => {
    const phone = await open()
    const network = online()
    const laptop = await openAnother(phone, {}, network)
    for (const url of [A, B]) setRules(url, { maxRate: 0 })
    await attach(phone, 'n1')
    await wait(10)
    for (const url of [A, B]) server(url).rules = { failsOnHead: true }
    const received = await photoOf(laptop, 'n1')
    const content = textOf(laptop, received)
    expect(await settle(content)).toBe('a picture')

    const other = await openAnother(phone, {}, network)
    await wait(20)
    network.isOnline = false
    const failure = settle(other.files.get(received), 5)
    await expect(failure).rejects.toThrow(FileUnavailableError)
    await expect(failure).rejects.toMatchObject({
      isMissing: false, providers: expect.arrayContaining([A, B].map((url) => ({ url, reason: 'the connection failed' }))),
    })
  })

  test('is read from another server when one lies, does not answer or lacks it', async () => {
    const phone = await open()
    const laptop = await openAnother(phone)
    const photos = [await attach(phone, 'n1', picture('one')), await attach(phone, 'n2', picture('two')), await attach(phone, 'n3', picture('three'))]
    await wait(20)
    await phone.close()
    for (const url of [A, B]) server(url).rules = { corrupts: 1 }
    const failure = settle(laptop.files.get(photos[0]!))
    await expect(failure).rejects.toMatchObject({ providers: [{ reason: 'the server sent something else' }, { reason: 'the server sent something else' }] })
    server(B).rules = {}
    expect(await settle(textOf(laptop, photos[0]!))).toBe('one')
    server(A).isUp = false
    expect(await settle(textOf(laptop, photos[1]!))).toBe('two')
    server(A).isUp = true
    server(A).rules = {}
    server(A).files.clear()
    expect(await settle(textOf(laptop, photos[2]!))).toBe('three')
  })

  test('that this device never opened is kept alive on the servers, and repaired', async () => {
    for (const url of [A, B]) setRules(url, { keepsUnread: 7 * DAY })
    const [phone, disk] = [await open(), new MemoryStorage()]
    let laptop = await openAnother(phone, { storage: new MemoryStorage(disk) })
    const photo = await attach(phone, 'n1')
    await wait(20)
    await phone.close()
    for (let week = 0; week < 5; week++) {
      laptop = await reopenAfter(6 * DAY, laptop, disk)
      if (week === 3) server(A).files.clear()
      await wait(20)
    }
    expect([server(A).files.size, server(B).files.size]).toEqual([1, 1])
    for (const url of [A, B]) server(url).isUp = false
    // It only had to download it for the server that lost it.
    expect(await textOf(laptop, photo)).toBe('a picture')
  })

  test('is not downloaded for a server that refuses its type', async () => {
    setRules(B, { accepts: 'image/' })
    const phone = await open()
    const code = await phone.account.recoveryCode()
    for (let i = 0; i < 20; i++) await attach(phone, `n${i}`, picture(`picture ${i}`))
    const cover = await attach(phone, 'cover', picture('for everybody'), { public: true })
    await wait(60)
    await phone.close()
    server(B).files.clear()
    const laptop = await open()
    await laptop.account.restore(code)
    await wait(60)
    // Three refusals are enough, but two more can be on their way. The last one is the cover.
    expect(server(A).requests.filter((request) => request.startsWith('GET')).length).toBeLessThanOrEqual(6)
    expect([...server(B).files.keys()]).toEqual([cover.$file.sha256])
    expect(laptop.status.get()).toMatchObject({ pending: 0 })
  })

  test('is copied to a server even if it refuses other ones', async () => {
    const phone = await open()
    const code = await phone.account.recoveryCode()
    const large = [await attach(phone, 'large1', picture('x'.repeat(1001))), await attach(phone, 'large2', picture('x'.repeat(1002))), await attach(phone, 'large3', picture('x'.repeat(1003)))]
    const blocked = [await attach(phone, 'blocked1', picture('blocked'))]
    for (let i = 0; i < 10; i++) await attach(phone, `n${i}`, picture(`picture ${i}`))
    blocked.push(await attach(phone, 'blocked2', picture('blocked too')))
    await wait(60)
    await phone.close()
    server(B).files.clear()
    server(B).rules = { maxSize: 1000 }
    for (const { $file } of blocked) server(B).blocked.add($file.sha256 as string)
    const laptop = await open()
    await laptop.account.restore(code)
    await wait(60)
    expect(server(B).files.size).toBe(10)
    expect(large.some(({ $file }) => server(B).files.has($file.sha256 as string))).toBe(false)
  })

  test('that nobody has is not looked for all the time', async () => {
    const phone = await open()
    const code = await phone.account.recoveryCode()
    await attach(phone, 'n1')
    await wait(20)
    await phone.close()
    for (const url of [A, B]) server(url).files.clear()
    server(A).requests.length = 0
    const laptop = await open()
    await laptop.account.restore(code)
    await wait(20)
    const count = server(A).requests.length
    expect(count).toBeGreaterThan(0)
    await wait(20 * 3600)
    expect(server(A).requests).toHaveLength(count)
    await wait(6 * 3600)
    expect(server(A).requests.length).toBeGreaterThan(count)
  })

  test('that everybody lost fails, once it had the time to come', async () => {
    const phone = await open()
    const laptop = await openAnother(phone)
    const photo = await attach(phone, 'n1')
    await wait(20)
    await phone.close()
    for (const url of [A, B]) server(url).files.clear()
    const failure = settle(laptop.files.get(photo))
    const error = await failure.catch((error) => error)
    expect(error).toMatchObject({ isMissing: true })
    expect(error.providers.map(({ url }: { url: string }) => url).sort()).toEqual([A, B])
    await wait(3600)
    await expect(settle(laptop.files.get(photo), 2)).rejects.toThrow(FileUnavailableError)
  })

  test('is sent again to a server that lost it, as long as a device has it', async () => {
    const disk = new MemoryStorage()
    const phone = await open({ storage: new MemoryStorage(disk) })
    await attach(phone, 'n1')
    await wait(20)
    server(A).files.clear()
    const again = await reopenAfter(4 * DAY, phone, disk)
    await wait(20)
    expect([server(A).files.size, server(B).files.size]).toEqual([1, 1])
    expect([uploads(A), uploads(B)]).toEqual([2, 1])
    expect(again.status.get().pending).toBe(0)
  })

  test('that a server refuses is reported, and safe if another one took it', async () => {
    setRules(A, { accepts: 'image/' })
    const db = await open()
    await attach(db, 'n1')
    await wait(20)
    expect(db.status.get()).toMatchObject({ pending: 0, providers: [{}, { url: A, state: 'refused', reason: 'Server does not accept application/octet-stream blobs' }, { url: B }] })
    server(B).rules = { maxSize: 5 }
    await attach(db, 'n2', picture('another'))
    await wait(1000)
    expect(db.status.get()).toMatchObject({ pending: 1, providers: [{}, { url: A, state: 'refused' }, { url: B, state: 'refused', reason: 'File too large' }] })
    expect([uploads(A), uploads(B)]).toEqual([2, 2])
  })

  test('is not accepted when nothing can be done with it', async () => {
    const db = await open()
    await expect(db.files.add('text' as never)).rejects.toThrow(TypeError)
    await expect(db.files.add({ size: 100_000_001, arrayBuffer: () => {} } as never)).rejects.toThrow(FileTooLargeError)
    await expect(db.files.get({ $file: { sha256: 'x' } } as never)).rejects.toThrow(TypeError)
    await expect(db.files.get({ $file: { sha256: 'a'.repeat(64), size: 200_000_000, type: 'a/b' } })).rejects.toThrow(FileTooLargeError)
    const withoutServer = await open({ providers: [RELAY] })
    await expect(withoutServer.files.add(picture())).rejects.toThrow(NoFileServerError)
  })

  test('is asked with a proof when the server wants one, and slowly when it says so', async () => {
    setRules(A, { isPrivate: true })
    setRules(B, { maxRate: 1, saysRetryAfter: true })
    const phone = await open()
    const laptop = await openAnother(phone)
    const photos = await Promise.all(['one', 'two', 'three', 'four'].map((name) => attach(phone, name, picture(name))))
    await wait(120)
    expect([server(A).files.size, server(B).files.size, phone.status.get().pending]).toEqual([4, 4, 0])
    expect(await settle(textOf(laptop, photos[3]!))).toBe('four')
  })

  test('is uploaded by one tab, and known by the other', async () => {
    const disk = new MemoryStorage()
    const held = new Set<string>()
    const lock = async (name: string, work: () => Promise<void>) => {
      if (held.has(name)) return
      held.add(name)
      await work().finally(() => held.delete(name))
    }
    const [one, two] = [await open({ storage: new MemoryStorage(disk) }, online(), { lock }), await open({ storage: new MemoryStorage(disk) }, online(), { lock })]
    await attach(one, 'n1')
    expect(await textOf(two, await photoOf(one, 'n1'))).toBe('a picture')
    await wait(60)
    expect([uploads(A), uploads(B), one.status.get().pending, two.status.get().pending]).toEqual([1, 1, 0, 0])
  })
})

describe('a public file', () => {
  const PUBLIC = { public: true }

  test('has an address, and is signed by another key', async () => {
    const db = await open()
    const cover = await attach(db, 'n1', picture('for everybody'), PUBLIC)
    await wait(20)
    const url = db.files.url(cover)
    expect(url).toBe(`${A}/${cover.$file.sha256 as string}`)
    const stored = server(A).files.get(cover.$file.sha256 as string)!
    expect([stored.type, Buffer.from(stored.blob).toString()]).toEqual(['image/png', 'for everybody'])
    const [writer] = [...relays.get(RELAY)!.events.values()].map(({ pubkey }) => pubkey)
    expect(writer).toBeDefined()
    expect([...stored.owners]).not.toContain(writer)
    expect(await textOf(db, cover)).toBe('for everybody')
    const secret = await db.files.add(picture())
    expect(() => db.files.url(secret)).toThrow('encrypted')
  })

  test('has the address of a server that holds it', async () => {
    setRules(A, { maxSize: 5 })
    const db = await open()
    const cover = await attach(db, 'n1', picture('for everybody'), PUBLIC)
    await wait(20)
    expect(db.files.url(cover)).toBe(`${B}/${cover.$file.sha256 as string}`)
  })

  test('that someone else uploaded is owned too, to delete it one day', async () => {
    const [mine, yours] = [await open(), await open()]
    await attach(yours, 'n1', picture('the same'), PUBLIC)
    await wait(20)
    const photo = await attach(mine, 'n1', picture('the same'), PUBLIC)
    await wait(20)
    const hash = photo.$file.sha256 as string
    expect(server(A).files.get(hash)!.owners.size).toBe(2)
    await settle(mine.account.erase())
    expect(server(A).files.get(hash)!.owners.size).toBe(1)
    expect(await textOf(yours, photo)).toBe('the same')
  })
})

describe('an unused file', () => {
  test('is deleted by a device that never opened it, if the others are gone', async () => {
    const [phone, disk] = [await open(), new MemoryStorage()]
    const laptop = await openAnother(phone, { storage: new MemoryStorage(disk) })
    await attach(phone, 'n1')
    await wait(20)
    await phone.close()
    await laptop.collection('notes').doc('n1').delete()
    await wait(20)
    await reopenAfter(31 * DAY, laptop, disk)
    await wait(20)
    expect([server(A).files.size, server(B).files.size]).toEqual([0, 0])
  })

  test('that comes back goes again to the servers that deleted it', async () => {
    const disk = new MemoryStorage()
    const phone = await open({ storage: new MemoryStorage(disk) })
    const cover = await attach(phone, 'n1', picture(), { public: true })
    await wait(20)
    await phone.collection('notes').doc('n1').delete()
    await wait(20)
    server(B).isUp = false
    const later = await reopenAfter(31 * DAY, phone, disk)
    await wait(20)
    expect([server(A).files.size, server(B).files.size]).toEqual([0, 1])
    server(A).isUp = false
    await later.collection('notes').doc('n2').set({ cover })
    expect(later.files.url(cover)).toBe(`${B}/${cover.$file.sha256 as string}`)
    for (const url of [A, B]) server(url).isUp = true
    await wait(600)
    expect([server(A).files.size, server(B).files.size]).toEqual([1, 1])
  })

  test('is deleted from the servers and the device after 30 days', async () => {
    const disk = new MemoryStorage()
    const phone = await open({ storage: new MemoryStorage(disk) })
    const kept = await attach(phone, 'kept', picture('kept'))
    const photo = await attach(phone, 'n1')
    await phone.files.add(picture('never used'))
    await wait(20)
    await phone.collection('notes').doc('n1').delete()
    await wait(20)
    expect(server(A).files.size).toBe(2)
    const later = await reopenAfter(KEEP_UNUSED - DAY, phone, disk)
    await wait(20)
    expect([server(A).files.size, server(B).files.size]).toEqual([2, 2])
    expect(await textOf(later, photo)).toBe('a picture')
    const muchLater = await reopenAfter(2 * DAY, later, disk)
    await wait(20)
    expect([...server(A).files.keys(), ...server(B).files.keys()]).toEqual([kept.$file.sha256, kept.$file.sha256])
    await expect(settle(muchLater.files.get(photo), 2)).rejects.toThrow(FileUnavailableError)
    const names = [...(await disk.read()).keys()].filter((name) => /^(file|unused):/.test(name))
    expect(names).toEqual([`file:${kept.$file.sha256 as string}`])
  })

  test('stays if another device used it again, even when this one learns it late', async () => {
    const [disk, network] = [new MemoryStorage(), online()]
    const phone = await open({ storage: new MemoryStorage(disk) })
    const laptop = await openAnother(phone, {}, network)
    const photo = await attach(phone, 'n1')
    await wait(20)
    await phone.collection('notes').doc('n1').delete()
    await wait(20)
    await laptop.collection('notes').doc('n2').set({ photo })
    await wait(20)
    await phone.close()
    relays.get(RELAY)!.isUp = false
    vi.setSystemTime(Date.now() + 31 * DAY * 1000)
    const again = await open({ storage: new MemoryStorage(disk) })
    await wait(60)
    expect(server(A).files.size).toBe(1)
    relays.get(RELAY)!.isUp = true
    await wait(600)
    expect(again.status.get().providers[0]).toEqual({ url: RELAY, state: 'connected' })
    expect([server(A).files.size, server(B).files.size]).toEqual([1, 1])
  })

  test('is not deleted while the relays cannot tell who uses it', async () => {
    const disk = new MemoryStorage()
    const phone = await open({ storage: new MemoryStorage(disk) })
    await attach(phone, 'n1')
    await wait(20)
    await phone.collection('notes').doc('n1').delete()
    await wait(20)
    relays.get(RELAY)!.isUp = false
    await reopenAfter(31 * DAY, phone, disk)
    await wait(60)
    expect(server(A).files.size).toBe(1)
    relays.get(RELAY)!.isUp = true
    await wait(600)
    expect([server(A).files.size, server(B).files.size]).toEqual([0, 0])
  })
})

describe('two tabs', () => {
  test('clean what the other one added, even if the disk failed for a moment', async () => {
    const disk = new MemoryStorage()
    const fragile = new (class extends MemoryStorage {
      failures = 0
      override update(keys: readonly string[], change: (current: Entries) => Changes): Promise<void> {
        return this.failures-- > 0 ? Promise.reject(new Error('the disk is full')) : super.update(keys, change)
      }
    })(disk)
    const one = await open({ storage: new MemoryStorage(disk) })
    await open({ storage: fragile })
    await wait(20)
    // It tries again at once, then later.
    fragile.failures = 2
    await one.files.add(picture())
    await one.close()
    await wait(20)
    vi.setSystemTime(Date.now() + 31 * DAY * 1000)
    await wait(3700)
    expect([...(await disk.read()).keys()].filter((name) => /^(file|unused):/.test(name))).toEqual([])
  })

  test('do not fight when one of them cannot read the documents', async () => {
    const disk = new MemoryStorage()
    const blind = new (class extends MemoryStorage {
      updates = 0
      override read(keys?: readonly string[]): Promise<Entries> {
        return keys?.some((key) => key.startsWith('document:')) ? Promise.reject(new Error('the disk is slow')) : super.read(keys)
      }
      override update(keys: readonly string[], change: (current: Entries) => Changes): Promise<void> {
        return this.updates++ > 200 ? new Promise(() => {}) : super.update(keys, change)
      }
    })(disk)
    const network = { ...online(), isOnline: false }
    const one = await open({ storage: new MemoryStorage(disk) }, network)
    await attach(one, 'n1')
    await open({ storage: blind }, network)
    blind.updates = 0
    await attach(one, 'n1', picture('another'))
    await wait(60)
    expect(blind.updates).toBeLessThan(100)
  })

  test('clean the device in the end, even if the disk fails once', async () => {
    const disk = new MemoryStorage()
    const first = await open({ storage: new MemoryStorage(disk) })
    await attach(first, 'n1')
    await wait(20)
    await first.collection('notes').doc('n1').delete()
    await wait(20)
    await first.close()
    vi.setSystemTime(Date.now() + 31 * DAY * 1000)
    let isBroken = true
    const fragile = new (class extends MemoryStorage {
      override update(keys: readonly string[], change: (current: Entries) => Changes): Promise<void> {
        return super.update(keys, (current) => {
          const changes = change(current)
          if (isBroken && [...changes].some(([key, value]) => key.startsWith('unused:') && value === undefined)) throw new Error('the disk is full')
          return changes
        })
      }
    })(disk)
    await open({ storage: fragile })
    await wait(60)
    isBroken = false
    await wait(3600)
    expect([...(await disk.read()).keys()].filter((name) => /^(file|unused):/.test(name))).toEqual([])
  })
})

describe('other providers', () => {
  test('a file server that joins the list gets every file, from any device', async () => {
    const phone = await open()
    const photos = [await attach(phone, 'n1', picture('one')), await attach(phone, 'n2', picture('two'))]
    await wait(20)
    // This device never opened the files.
    const laptop = await openAnother(phone)
    await wait(20)
    await phone.close()
    await laptop.providers.set([RELAY, C])
    await wait(20)
    expect([...server(C).files.keys()].sort()).toEqual(photos.map(({ $file }) => $file.sha256).sort())
    for (const url of [A, B]) server(url).isUp = false
    const tablet = await openAnother(laptop)
    await wait(20)
    expect(await settle(textOf(tablet, photos[0]!))).toBe('one')
  })

  test('former servers still give what the new one did not get yet', async () => {
    const phone = await open()
    const laptop = await openAnother(phone)
    const photo = await attach(phone, 'n1')
    await wait(20)
    server(C).isUp = false
    await laptop.providers.set([RELAY, C])
    await wait(20)
    await phone.close()
    expect(await settle(textOf(laptop, photo))).toBe('a picture')
    expect(laptop.status.get().pending).toBe(1)
    server(C).isUp = true
    await wait(400)
    expect([server(C).files.size, laptop.status.get().pending]).toEqual([1, 0])
  })

  test('a server that joins gets the files later if they cannot be read yet', async () => {
    const phone = await open()
    const laptop = await openAnother(phone)
    await attach(phone, 'n1')
    await wait(20)
    await phone.close()
    for (const url of [A, B]) server(url).isUp = false
    await laptop.providers.set([RELAY, C])
    await wait(20)
    expect(server(C).files.size).toBe(0)
    for (const url of [A, B]) server(url).isUp = true
    await wait(400)
    expect(server(C).files.size).toBe(1)
  })

  test('a new key takes the files from the former one, to be able to delete them', async () => {
    const [phone, stranger, disk] = [await open(), await open(), new MemoryStorage()]
    setRules(A, { failsForStrangers: true })
    setRules(B, { deletesForAll: true })
    const other = await open({ storage: new MemoryStorage(disk) })
    await attach(phone, 'mine', picture('mine'))
    const cover = await attach(other, 'n1', picture('cover'), { public: true })
    await wait(20)
    const owners = (url: string) => [...server(url).files.get(cover.$file.sha256 as string)!.owners]
    const [before] = owners(A)
    const code = await phone.account.recoveryCode()
    // It would put the file back by itself.
    await phone.close()
    await other.account.restore(code)
    await wait(20)
    for (const url of [A, B]) {
      expect(owners(url)).toHaveLength(1)
      expect(owners(url)).not.toContain(before)
    }
    expect(other.status.get().pending).toBe(0)
    for (const url of [A, B]) server(url).isUp = false
    await other.account.restore(await stranger.account.recoveryCode())
    await other.collection('notes').doc('n1').delete()
    await wait(20)
    for (const url of [A, B]) server(url).isUp = true
    await reopenAfter(31 * DAY, other, disk)
    await wait(20)
    expect([server(A), server(B)].map(({ files }) => files.has(cover.$file.sha256 as string))).toEqual([false, false])
  })
})

describe('the device', () => {
  test('forgets the files that were not read for long, unless it is the only one to have them', async () => {
    setRules(B, { maxSize: 0 })
    const db = await open({}, online(), { cacheSize: 250 })
    const big = (name: string) => picture(name.repeat(100))
    const photos: FileValue[] = []
    for (const name of ['a', 'b']) {
      photos.push(await attach(db, name, big(name)))
      await wait(20)
    }
    server(A).isUp = false
    photos.push(await attach(db, 'c', big('c')))
    photos.push(await attach(db, 'd', big('d')))
    await wait(20)
    // `c` and `d` are nowhere else: `a` and `b` had to leave.
    expect(await textOf(db, photos[2]!)).toBe('c'.repeat(100))
    expect(await textOf(db, photos[3]!)).toBe('d'.repeat(100))
    await expect(settle(db.files.get(photos[0]!))).rejects.toThrow(FileUnavailableError)
    server(A).isUp = true
    await wait(400)
    expect(await settle(textOf(db, photos[0]!))).toBe('a'.repeat(100))
    expect(db.status.get().pending).toBe(0)
  })

  test('gives a file back to a server that lost it, when it has to download it again', async () => {
    const db = await open({}, online(), { cacheSize: 150 })
    server(B).isUp = false
    const photo = await attach(db, 'a', picture('a'.repeat(100)))
    await wait(20)
    server(B).isUp = true
    await wait(60)
    await attach(db, 'b', picture('b'.repeat(100)))
    await wait(20)
    server(A).files.clear()
    expect(await settle(textOf(db, photo))).toBe('a'.repeat(100))
    await wait(20)
    expect([...server(A).files.keys()]).toEqual([photo.$file.sha256])
  })

  test('makes room when the browser has none left', async () => {
    const disk = new (class extends MemoryStorage {
      room = 250
      used = 0
      override update(keys: readonly string[], change: (current: Entries) => Changes): Promise<void> {
        return super.update(keys, (current) => {
          const changes = change(current)
          let used = this.used
          for (const [key, value] of changes) if (key.startsWith('blob:')) used += value instanceof Uint8Array ? value.length : -116
          if (used > this.room) throw new DOMException('full', 'QuotaExceededError')
          this.used = used
          return changes
        })
      }
    })()
    const db = await open({ storage: disk })
    const photos: FileValue[] = []
    for (const name of ['a', 'b', 'c', 'd']) {
      photos.push(await attach(db, name, picture(name.repeat(100))))
      await wait(20)
    }
    expect(db.status.get().pending).toBe(0)
    expect(await settle(textOf(db, photos[0]!))).toBe('a'.repeat(100))
    for (const url of [A, B]) server(url).isUp = false
    await attach(db, 'e', picture('e'.repeat(100)))
    await attach(db, 'f', picture('f'.repeat(100)))
    await expect(db.files.add(picture('g'.repeat(100)))).rejects.toThrow('full')
    await wait(20)
    expect(db.status.get().pending).toBe(2)
  })

  test('has nothing left after a sign-out', async () => {
    const disk = new MemoryStorage()
    const db = await open({ storage: new MemoryStorage(disk) })
    const photo = await attach(db, 'n1')
    await wait(20)
    await db.account.signOut()
    expect((await disk.read()).size).toBe(0)
    expect(await disk.readBlob(`blob:${photo.$file.sha256 as string}`)).toBeUndefined()
    expect(server(A).files.size).toBe(1)
  })
})

describe('erase', () => {
  test('deletes the files everywhere, former servers and former keys included', async () => {
    const db = await open()
    await attach(db, 'n1', picture('one'))
    await attach(db, 'n2', picture('two'), { public: true })
    await wait(20)
    await db.collection('notes').doc('n1').delete()
    await db.providers.set([RELAY, C])
    await wait(20)
    await settle(db.account.connect(createSigner()))
    await wait(20)
    expect([A, B, C].map((url) => server(url).files.size)).toEqual([2, 2, 1])
    const report = await settle(db.account.erase())
    expect(report.waiting).toEqual([])
    expect(report.erased).toEqual(expect.arrayContaining([RELAY, A, B, C]))
    expect([A, B, C].map((url) => server(url).files.size)).toEqual([0, 0, 0])
  })

  test('deletes what each key of the identity uploaded', async () => {
    const [phone, laptop, signer] = [await open(), await open(), createSigner()]
    await attach(phone, 'n1', picture('one'))
    await attach(laptop, 'n2', picture('two'))
    await wait(20)
    await settle(phone.account.connect(signer))
    await settle(laptop.account.connect(createSigner(signer.secretKey)))
    await wait(60)
    expect([server(A).files.size, server(B).files.size]).toEqual([2, 2])
    expect((await settle(phone.account.erase())).waiting).toEqual([])
    expect([server(A).files.size, server(B).files.size]).toEqual([0, 0])
  })

  test('deletes what a former key uploaded, even if the servers did not hear about the new one', async () => {
    const [phone, other] = [await open(), await open()]
    await attach(other, 'n1')
    await wait(20)
    for (const url of [A, B]) server(url).isUp = false
    await other.account.restore(await phone.account.recoveryCode())
    await wait(1)
    for (const url of [A, B]) server(url).isUp = true
    expect((await settle(other.account.erase())).waiting).toEqual([])
    expect([server(A).files.size, server(B).files.size]).toEqual([0, 0])
  })

  test.each([
    ['both keys', [0, 1], {}], ['the last key', [1], {}],
    ['both keys', [0, 1], { failsForStrangers: true }], ['the first key', [0], { failsForStrangers: true }], ['the last key', [1], { failsForStrangers: true }],
  ])('uses every key: %s sent it (%j, %j)', async (_, senders, rules) => {
    setRules(A, rules)
    const keys = [generateSecretKey(), generateSecretKey()]
    await settle(eraseFilesFrom(A, ...sentBy(keys, senders.map((i) => keys[i]!))))
    expect(server(A).files.size).toBe(0)
  })

  test('does not take the failure of a server for a deletion', async () => {
    setRules(A, { failsForStrangers: true, failsOnHead: true })
    await expect(settle(eraseFilesFrom(A, ...sentBy([generateSecretKey()], [generateSecretKey()])))).rejects.toThrow('You are not an owner of this blob')
    expect(server(A).files.size).toBe(1)
  })

  /** What to erase with these keys, once these other ones uploaded it. */
  const sentBy = (keys: Uint8Array[], senders: Uint8Array[]) => {
    const hash = 'a'.repeat(64)
    server(A).files.set(hash, { blob: new Uint8Array(1), type: 'a/b', owners: new Set(senders.map((key) => dataCodec(key).author!)), readAt: 0 })
    const erasure = { keys: keys.map(bytesToHex), relays: [], files: [hash], since: 0 }
    const options = { createCodec: dataCodec, webSocket: FakeSocket.to(relays, online(), random, 100), fetch: fetchFrom(servers, online(), random, 100), now: () => Date.now() }
    return [erasure, options] as const
  }

  test('says which servers are left, and asks them again later', async () => {
    const disk = new MemoryStorage()
    const db = await open({ storage: new MemoryStorage(disk) })
    await attach(db, 'n1')
    await wait(20)
    server(A).isUp = false
    server(B).rules = { keepsDeleted: true }
    const report = await settle(db.account.erase())
    expect(report.erased).toEqual([RELAY])
    expect(report.waiting).toEqual([{ url: A, reason: 'the connection failed' }, { url: B, reason: 'the server keeps the files' }])
    server(A).isUp = true
    server(B).rules = {}
    await open({ storage: new MemoryStorage(disk) })
    await wait(20)
    expect([server(A).files.size, server(B).files.size]).toEqual([0, 0])
    expect([...(await disk.read()).keys()]).not.toContain('erasures')
  })
})
