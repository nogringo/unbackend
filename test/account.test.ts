import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { open as openDatabase, type Database, type OpenOptions } from '../src/database.js'
import { ClosedError, NoProviderError, PendingChangesError, SignerNeededError } from '../src/errors.js'
import { MemoryStorage } from '../src/storage.js'
import { IdentityKeys, type StoredIdentity } from '../src/identity.js'
import { DATA_KIND } from '../src/nostr.js'
import { GIVE_UP_AFTER, planRelays } from '../src/providers.js'
import type { Entries } from '../src/storage.js'
import { Sync } from '../src/sync.js'
import { createSigner } from './signer.js'
import { FakeRelay, FakeSocket, type NetworkAccess, type RelayRules } from './simulation/network.js'
import { Random } from './simulation/world.js'

const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((name) => `wss://${name}.example.com`) as [string, string, string, string]
const random = new Random(1)
let relays: Map<string, FakeRelay>
const opened = new Set<Database>()

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 })
  relays = new Map()
  for (const url of [A, B, C, D]) setRules(url, {})
})
afterEach(() => {
  for (const db of opened) void db.close()
  opened.clear()
  vi.useRealTimers()
})

const setRules = (url: string, rules: RelayRules) => void relays.set(url, new FakeRelay(rules))
const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000)
const online = (): NetworkAccess => ({ isOnline: true, sockets: new Set() })
const relay = (url: string) => relays.get(url)!
const documents = (url: string) => [...relay(url).events.values()].filter(({ kind }) => kind === DATA_KIND)

async function open(options: Partial<OpenOptions> = {}, network = online()): Promise<Database> {
  const db = await openDatabase(
    { app: 'com.example.notes', providers: [A], storage: new MemoryStorage(), ...options },
    { webSocket: FakeSocket.to(relays, network, random, 100), random: () => random.next() },
  )
  opened.add(db)
  return db
}

const write = (db: Database, id: string, data = { a: 1 }) => db.collection('notes').doc(id).set(data)
const ids = async (db: Database) => (await db.collection('notes').all()).map(({ id }) => id).sort()
/** Advances the time while it waits. */
async function settle<T>(promise: Promise<T>, seconds = 120): Promise<T> {
  let isDone = false
  promise.then(() => (isDone = true), () => (isDone = true))
  for (let i = 0; i < seconds * 10 && !isDone; i++) await wait(0.1)
  if (!isDone) throw new Error('It takes too long')
  return promise
}

describe('providers', () => {
  test('the data moves to the ones that the user chose, and the other devices follow', async () => {
    const [phone, laptop] = [await open(), await open()]
    await laptop.account.restore(await phone.account.recoveryCode())
    await write(phone, 'n1')
    await wait(20)
    expect(await ids(laptop)).toEqual(['n1'])
    expect(phone.providers.get()).toEqual([A])

    await phone.providers.set([`${B.toUpperCase()}/`, 'https://files.example.com', C])
    expect(phone.providers.get()).toEqual([B, C, 'https://files.example.com'])
    await wait(20)
    expect(laptop.providers.get().sort()).toEqual([...phone.providers.get()].sort())
    for (const url of [B, C]) expect(documents(url)).toHaveLength(2)
    expect(phone.status.get()).toEqual({ pending: 0, connection: 'online', providers: [B, C].map((url) => ({ url, state: 'connected' })), needsSigner: false })

    const before = documents(A).length
    await write(laptop, 'n2')
    await wait(20)
    expect(await ids(phone)).toEqual(['n1', 'n2'])
    expect(documents(B)).toHaveLength(3)
    expect(documents(A)).toHaveLength(before)
  })

  test('a new device starts at the default ones, and finds the others', async () => {
    const phone = await open()
    await phone.providers.set([B])
    await write(phone, 'n1')
    await wait(20)
    expect(documents(A)).toHaveLength(1)
    const tablet = await open()
    await tablet.account.restore(await phone.account.recoveryCode())
    await wait(30)
    expect(tablet.providers.get()).toEqual([B])
    expect(await ids(tablet)).toEqual(['n1'])
    await phone.providers.set([C])
    await wait(30)
    expect(tablet.providers.get()).toEqual([C])
    expect(documents(C)).toHaveLength(2)
  })

  test('what only a former provider holds is read before it is left', async () => {
    const network = online()
    const [phone, lost] = [await open({}, network), await open()]
    await lost.account.restore(await phone.account.recoveryCode())
    await wait(10)
    relay(A).stop()
    await write(phone, 'n1')
    await phone.providers.set([B])
    await wait(60)
    // The other device did not hear about it, and disappears once its edit is on the only provider that it knows.
    relays.set(B, relay(B))
    relay(B).stop()
    network.isOnline = false
    relay(A).isUp = true
    await write(lost, 'n2')
    const isSent = () => documents(A).length > 0
    for (let i = 0; i < 6000 && !isSent(); i++) await wait(0.1)
    await lost.close()
    network.isOnline = true
    relay(B).isUp = true
    await wait(400)
    expect(await ids(phone)).toEqual(['n1', 'n2'])
    expect(documents(B)).toHaveLength(3)
    expect(phone.status.get().pending).toBe(0)
  })

  test('changes are pending until a provider of the list holds them', async () => {
    const phone = await open()
    await write(phone, 'n1')
    await wait(20)
    expect(phone.status.get().pending).toBe(0)
    relay(B).stop()
    await phone.providers.set([B])
    await wait(60)
    expect(phone.status.get().pending).toBe(1)
    await expect(phone.account.signOut()).rejects.toThrow(PendingChangesError)
    relay(B).isUp = true
    await wait(400)
    expect(phone.status.get().pending).toBe(0)
  })

  test('the list itself is pending until a default provider holds it, since new devices start there', async () => {
    const phone = await open()
    await wait(5)
    relay(A).stop()
    await phone.providers.set([B])
    await wait(60)
    expect(documents(B)).toHaveLength(1)
    expect(phone.status.get().pending).toBe(1)
    relay(A).isUp = true
    await wait(400)
    expect(phone.status.get().pending).toBe(0)
  })

  test('without a choice, those of the app are used again', async () => {
    const phone = await open()
    await write(phone, 'n1')
    await phone.providers.set([B])
    await wait(20)
    await phone.providers.set([])
    expect(phone.providers.get()).toEqual([A])
    await write(phone, 'n2')
    await wait(20)
    expect(documents(A)).toHaveLength(3)
    await expect(phone.providers.set(['ftp://a.example.com'])).rejects.toThrow(TypeError)
    expect(phone.providers.get()).toEqual([A])
  })

  test('two devices that choose at the same time keep both choices', async () => {
    const [phone, laptop] = [await open(), await open()]
    await laptop.account.restore(await phone.account.recoveryCode())
    await wait(10)
    await Promise.all([phone.providers.set([B]), laptop.providers.set([C])])
    await wait(40)
    for (const db of [phone, laptop]) expect(db.providers.get().sort()).toEqual([B, C])
  })

  test('when the app has other default providers, the former ones are read one last time', async () => {
    const disk = new MemoryStorage()
    const lost = await open()
    const first = await open({ storage: new MemoryStorage(disk) })
    await first.account.restore(await lost.account.recoveryCode())
    await wait(10)
    await first.close()
    await write(lost, 'n1')
    await wait(10)
    await lost.close()
    const updated = await open({ storage: new MemoryStorage(disk), providers: [B] })
    await wait(30)
    expect(await ids(updated)).toEqual(['n1'])
    expect(documents(B)).toHaveLength(1)
    expect(relay(A).sockets.size).toBe(0)
  })

  test('one that never comes back is given up', () => {
    const used = planRelays(undefined, [A], {}, 1000)
    expect(used).toEqual({ uses: new Map([[A, { read: 'all', write: 'all' }]]), known: { [A]: 'used' } })
    const leaving = planRelays(undefined, [B], used.known, 2000)
    expect(leaving.known).toEqual({ [B]: 'used', [A]: 2000 })
    expect(leaving.uses.get(A)).toEqual({ read: 'all', write: 'guide', isLast: true })
    expect([...planRelays(undefined, [B], leaving.known, 2000 + GIVE_UP_AFTER - 1).uses.keys()]).toEqual([B, A])
    expect([...planRelays(undefined, [B], leaving.known, 2000 + GIVE_UP_AFTER).uses.keys()]).toEqual([B])
  })
})

describe('an identity', () => {
  test('gives its data to a new device, without a code', async () => {
    const signer = createSigner()
    const [phone, laptop] = [await open(), await open()]
    await write(phone, 'n1')
    await write(laptop, 'n2')
    expect(phone.account.identity()).toBeNull()
    await settle(phone.account.connect(signer))
    expect(phone.account.identity()).toBe(signer.pubkey)
    expect(signer.requests).toEqual(['encrypt', 'sign 30078'])
    signer.requests.length = 0
    await settle(laptop.account.connect(signer))
    expect(signer.requests).toEqual(['decrypt'])
    expect(await laptop.account.recoveryCode()).toBe(await phone.account.recoveryCode())
    await wait(20)
    for (const db of [phone, laptop]) {
      expect(await ids(db)).toEqual(['n1', 'n2'])
      expect(db.status.get()).toMatchObject({ pending: 0, needsSigner: false })
    }
    const [event] = [...relay(A).events.values()].filter(({ pubkey }) => pubkey === signer.pubkey)
    expect(event!.tags).toEqual([['d', 'unbackend:com.example.notes']])
    expect(event!.content).not.toContain('keys')
  })

  test('two devices that connect at the same time end up with the same keys', async () => {
    const signer = createSigner()
    const [phone, laptop] = [await open(), await open()]
    await write(phone, 'n1')
    await write(laptop, 'n2')
    await settle(Promise.all([phone.account.connect(signer), laptop.account.connect(signer)]))
    await wait(30)
    expect(await laptop.account.recoveryCode()).toBe(await phone.account.recoveryCode())
    for (const db of [phone, laptop]) expect(await ids(db)).toEqual(['n1', 'n2'])
  })

  test('devices that could not see each other say that they need the signer', async () => {
    const signer = createSigner()
    const disks = [new MemoryStorage(), new MemoryStorage()]
    relay(B).stop()
    const phone = await open({ providers: [A, B], storage: new MemoryStorage(disks[0]) })
    await write(phone, 'n1')
    await settle(phone.account.connect(signer))
    await wait(5)
    await phone.close()
    relay(A).stop()
    relay(B).isUp = true
    const laptop = await open({ providers: [A, B], storage: new MemoryStorage(disks[1]) })
    await write(laptop, 'n2')
    await settle(laptop.account.connect(signer))
    await wait(5)
    await laptop.close()
    relay(A).isUp = true
    signer.requests.length = 0

    const again = [await open({ providers: [A, B], storage: new MemoryStorage(disks[0]) }), await open({ providers: [A, B], storage: new MemoryStorage(disks[1]) })]
    await wait(20)
    for (const db of again) expect(db.status.get().needsSigner).toBe(true)
    expect(signer.requests).toEqual([])
    for (const db of again) await settle(db.account.connect(signer))
    await wait(30)
    expect(await again[0]!.account.recoveryCode()).toBe(await again[1]!.account.recoveryCode())
    for (const db of again) {
      expect(await ids(db)).toEqual(['n1', 'n2'])
      expect(db.status.get()).toMatchObject({ pending: 0, needsSigner: false })
    }
  })

  test.each(['encrypt', 'sign'] as const)('a signer that refuses to %s new keys is not asked again and again', async (refused) => {
    const signer = createSigner()
    const network = online()
    relay(B).stop()
    const phone = await open({ providers: [A, B] }, network)
    let asked = 0
    // An endless loop would leave no time for the test to fail.
    const refuse = () => (++asked < 50 ? Promise.reject(new Error('the user said no')) : new Promise<never>(() => {}))
    let isRefusing = false
    const { encrypt, decrypt } = signer.nip44!
    await settle(phone.account.connect({
      ...signer,
      signEvent: (event) => (isRefusing && refused === 'sign' ? refuse() : signer.signEvent(event)),
      nip44: { decrypt, encrypt: (pubkey, text) => (isRefusing && refused === 'encrypt' ? refuse() : encrypt(pubkey, text)) },
    }))
    network.isOnline = false
    relay(A).stop()
    relay(B).isUp = true
    const laptop = await open({ providers: [A, B] })
    await settle(laptop.account.connect(signer))
    await laptop.close()

    isRefusing = true
    relay(A).isUp = true
    network.isOnline = true
    await wait(400)
    expect(asked).toBe(1)
    expect(phone.status.get().needsSigner).toBe(true)
    isRefusing = false
    await settle(phone.account.connect(signer))
    await wait(20)
    expect(phone.status.get()).toMatchObject({ pending: 0, needsSigner: false })
  })

  test.each(['refused', 'fooled', 'ignored'] as const)('proves who it is to a relay where strangers are %s', async (strangers) => {
    setRules(A, { strangers })
    const signer = createSigner()
    const [phone, laptop] = [await open(), await open()]
    await write(phone, 'n1')
    await settle(phone.account.connect(signer))
    await settle(laptop.account.connect(signer))
    await wait(20)
    expect(await ids(laptop)).toEqual(['n1'])
    expect(signer.requests.filter((request) => request === 'sign 22242')).toHaveLength(2)
  })

  test('nothing changes when the signer refuses, or when no provider answers', async () => {
    const signer = createSigner()
    const phone = await open()
    await settle(phone.account.connect(signer))
    const laptop = await open()
    const code = await laptop.account.recoveryCode()
    signer.refuses = true
    await expect(settle(laptop.account.connect(signer))).rejects.toThrow('the user said no')
    signer.refuses = false
    relay(A).stop()
    await expect(settle(laptop.account.connect(signer))).rejects.toThrow(NoProviderError)
    await expect(laptop.account.connect({ ...signer, nip44: undefined } as never)).rejects.toThrow('NIP-44')
    expect(await laptop.account.recoveryCode()).toBe(code)
    expect(laptop.account.identity()).toBeNull()
    await wait(60)
    expect(relay(A).sockets.size).toBe(0)
  })

  test('is not connected until a default provider holds its keys, since new devices start there', async () => {
    const signer = createSigner()
    const phone = await open({ providers: [A, B] })
    await phone.providers.set([C])
    await wait(20)
    for (const url of [A, B]) relay(url).stop()
    await expect(settle(phone.account.connect(signer))).rejects.toThrow(NoProviderError)
    expect(phone.account.identity()).toBeNull()
    relay(B).isUp = true
    await settle(phone.account.connect(signer))
    expect(phone.account.identity()).toBe(signer.pubkey)
  })

  test('closing the app stops a connection in progress', async () => {
    const signer = createSigner()
    const phone = await open()
    signer.nip44!.encrypt = () => new Promise(() => {})
    relay(A).stop()
    const failure = expect(phone.account.connect(signer)).rejects.toThrow(ClosedError)
    await wait(0)
    await phone.close()
    await failure
    await wait(60)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('goes to a provider that lost it or joined later, without the signer', async () => {
    const signer = createSigner()
    const disk = new MemoryStorage()
    const first = await open({ storage: new MemoryStorage(disk) })
    await settle(first.account.connect(signer))
    await first.close()
    relay(A).events.clear()
    signer.requests.length = 0
    const second = await open({ storage: new MemoryStorage(disk) })
    await second.providers.set([B])
    await wait(30)
    for (const url of [A, B]) expect(documents(url).filter(({ pubkey }) => pubkey === signer.pubkey)).toHaveLength(1)
    expect(second.status.get()).toMatchObject({ pending: 0, needsSigner: false })
    expect(signer.requests).toEqual([])
  })

  test('the signer is asked for again when nobody knows if the providers still have the keys', async () => {
    setRules(A, { strangers: 'refused' })
    const signer = createSigner()
    const disk = new MemoryStorage()
    const first = await open({ storage: new MemoryStorage(disk) })
    await settle(first.account.connect(signer))
    await first.close()
    const later = async (days: number) => {
      vi.setSystemTime(Date.now() + days * 86_400_000)
      const db = await open({ storage: new MemoryStorage(disk) })
      await wait(10)
      return db
    }
    const second = await later(13)
    expect(second.status.get().needsSigner).toBe(false)
    await second.close()
    relay(A).events.clear()
    const third = await later(2)
    expect(third.status.get().needsSigner).toBe(true)
    await settle(third.account.connect(signer))
    expect(third.status.get().needsSigner).toBe(false)
    expect(documents(A)).toHaveLength(1)
  })

  test('the other tabs follow', async () => {
    const signer = createSigner()
    const phone = await open()
    await write(phone, 'n1')
    await settle(phone.account.connect(signer))
    const disk = new MemoryStorage()
    const tabs = [await open({ storage: new MemoryStorage(disk) }), await open({ storage: new MemoryStorage(disk) })]
    await write(tabs[1]!, 'n2')
    await settle(tabs[0]!.account.connect(signer))
    await wait(30)
    for (const tab of tabs) {
      expect(tab.account.identity()).toBe(signer.pubkey)
      expect(await tab.account.recoveryCode()).toBe(await phone.account.recoveryCode())
      expect(await ids(tab)).toEqual(['n1', 'n2'])
      expect(tab.status.get()).toMatchObject({ pending: 0, needsSigner: false })
    }
  })

  test('keys written by a later version are not replaced', async () => {
    const signer = createSigner()
    const content = await signer.nip44!.encrypt(signer.pubkey, '{"v":2}')
    const created_at = Math.floor(Date.now() / 1000)
    const event = await signer.signEvent({ kind: DATA_KIND, created_at, tags: [['d', 'unbackend:com.example.notes']], content })
    relay(A).store(event)
    await expect(settle((await open()).account.connect(signer))).rejects.toThrow('later version')
    await wait(30)
    expect(documents(A)).toEqual([event])
  })
})

describe('erasing', () => {
  test.each([true, false])('leaves nothing on the providers and the other devices (NIP-62 supported: %s)', async (vanishes) => {
    for (const url of [A, B]) setRules(url, { vanishes, pageSize: 120 })
    const onclose = vi.fn()
    const disk = new MemoryStorage()
    const phone = await open({ providers: [A, B], storage: new MemoryStorage(disk) })
    const tab = await open({ providers: [A, B], storage: new MemoryStorage(disk), onclose: (reason) => onclose('tab', reason) })
    const laptop = await open({ providers: [A, B], onclose: (reason) => onclose('laptop', reason) })
    await laptop.account.restore(await phone.account.recoveryCode())
    for (let i = 0; i < 250; i++) void write(phone, `n${i}`)
    await wait(60)
    expect(await ids(laptop)).toHaveLength(250)

    const report = await settle(phone.account.erase())
    expect(report).toEqual({ erased: [A, B], waiting: [] })
    await wait(60)
    for (const url of [A, B]) expect(documents(url)).toEqual([])
    expect(onclose.mock.calls.sort()).toEqual([['laptop', 'erased'], ['tab', 'erased']])
    expect([...(await disk.read()).keys()].filter((key) => key !== 'erased' && key !== 'erasures')).toEqual([])
    await expect(write(phone, 'n1')).rejects.toThrow(ClosedError)
    await expect(write(tab, 'n1')).rejects.toThrow(ClosedError)
  })

  test('goes on later with a provider that did not answer, even if the user signs out of the next account', async () => {
    const disk = new MemoryStorage()
    const phone = await open({ providers: [A, B], storage: new MemoryStorage(disk) })
    await write(phone, 'n1')
    await wait(20)
    relay(B).stop()
    const report = await settle(phone.account.erase())
    expect(report).toEqual({ erased: [A], waiting: [{ url: B, reason: 'the connection failed' }] })
    const next = await open({ providers: [A, B], storage: new MemoryStorage(disk) })
    expect(await ids(next)).toEqual([])
    await write(next, 'n2')
    await wait(20)
    await next.account.signOut()
    relay(B).isUp = true
    expect(documents(B)).toHaveLength(1)
    const last = await open({ providers: [A, B], storage: new MemoryStorage(disk) })
    await wait(20)
    expect(documents(B)).toEqual([])
    expect((await disk.read()).has('erasures')).toBe(false)
    expect(await ids(last)).toEqual([])
  })

  test('covers the providers that the user left', async () => {
    const phone = await open()
    await write(phone, 'n1')
    await wait(10)
    await phone.providers.set([B])
    await wait(20)
    await phone.providers.set([C])
    await wait(20)
    expect([...(await settle(phone.account.erase())).erased].sort()).toEqual([A, B, C])
    for (const url of [A, B, C]) expect(documents(url)).toEqual([])
  })

  test('covers what was sent under a former key, which another device can go on using', async () => {
    setRules(A, { remembersDeletions: true })
    const [phone, tablet, laptop] = [await open(), await open({ onclose: () => expect.unreachable() }), await open()]
    await tablet.account.restore(await phone.account.recoveryCode())
    await write(phone, 'n1')
    await write(tablet, 'n2')
    await wait(20)
    await phone.account.restore(await laptop.account.recoveryCode())
    await wait(20)
    expect(documents(A)).toHaveLength(4)

    await tablet.close()
    expect(await settle(phone.account.erase())).toEqual({ erased: [A], waiting: [] })
    expect(documents(A)).toEqual([])
  })

  test('a device that still uses the key puts its documents back', async () => {
    setRules(A, { remembersDeletions: true })
    const onclose = vi.fn()
    const [phone, tablet, laptop] = [await open(), await open({ onclose }), await open()]
    await tablet.account.restore(await phone.account.recoveryCode())
    await write(phone, 'n1')
    await wait(20)
    await phone.account.restore(await laptop.account.recoveryCode())
    await wait(20)
    await settle(phone.account.erase())

    relay(A).stop()
    relay(A).isUp = true
    await wait(60)
    expect(onclose).not.toHaveBeenCalled()
    expect(await ids(tablet)).toEqual(['n1'])
    expect(documents(A)).toHaveLength(1)
    expect(tablet.status.get()).toMatchObject({ pending: 0, providers: [{ state: 'connected' }] })
  })

  describe('with two key events, on providers that only delete by id', () => {
    const signer = createSigner()
    const keyEvents = () => [A, B].map((url) => documents(url).find(({ pubkey }) => pubkey === signer.pubkey))
    let disk: MemoryStorage
    const reopen = () => open({ providers: [A, B], storage: new MemoryStorage(disk) })

    /** Two devices that cannot see each other connect the same identity. */
    beforeEach(async () => {
      for (const url of [A, B]) setRules(url, { ignoresAddresses: true })
      for (const [here, elsewhere] of [[A, B], [B, A]] as const) {
        relay(here).isUp = true
        relay(elsewhere).stop()
        disk = new MemoryStorage()
        const db = await reopen()
        await settle(db.account.connect(signer))
        await wait(5)
        await db.close()
      }
      relay(A).isUp = true
    })

    test('covers one that this device could not read without the signer', async () => {
      const phone = await reopen()
      await wait(20)
      expect(phone.status.get().needsSigner).toBe(true)
      expect(await settle(phone.account.erase({ signer }))).toEqual({ erased: [A, B], waiting: [] })
      expect([...documents(A), ...documents(B)]).toEqual([])
    })

    test('covers an old one that a provider still has', async () => {
      const [old] = keyEvents()
      const phone = await reopen()
      await settle(phone.account.connect(signer))
      await wait(20)
      const [current, copy] = keyEvents()
      expect(copy).toEqual(current)
      expect(current).not.toEqual(old)

      relay(A).stop()
      relay(A).events.clear()
      relay(A).store(old!)
      expect(await settle(phone.account.erase())).toEqual({ erased: [B], waiting: [{ url: A, reason: 'the connection failed' }] })
      expect(documents(B)).toEqual([])
      relay(A).isUp = true
      await reopen()
      await wait(20)
      expect(documents(A)).toEqual([])
      expect((await disk.read()).has('erasures')).toBe(false)
    })
  })

  test('says that a provider keeps a key event, and erases the rest', async () => {
    setRules(A, { ignoresAddresses: true })
    const signer = createSigner()
    const [phone, laptop] = [await open(), await open()]
    await write(phone, 'n1')
    await wait(20)
    await phone.account.restore(await laptop.account.recoveryCode())
    await settle(phone.account.connect(signer))
    await wait(20)
    const [current] = documents(A).filter(({ pubkey }) => pubkey === signer.pubkey)
    const { kind, tags, content } = current!
    const unknown = await signer.signEvent({ kind, tags, content, created_at: Math.floor(Date.now() / 1000) })
    relay(A).store(unknown)
    expect(await settle(phone.account.erase())).toEqual({ erased: [], waiting: [{ url: A, reason: 'the server keeps the keys of the identity' }] })
    expect(documents(A)).toEqual([unknown])
  })

  test('takes the signer of the identity, which can start again', async () => {
    const signer = createSigner()
    const disk = new MemoryStorage()
    const first = await open({ storage: new MemoryStorage(disk) })
    await write(first, 'n1')
    await settle(first.account.connect(signer))
    await wait(10)
    await first.close()
    const phone = await open({ storage: new MemoryStorage(disk) })
    await wait(10)
    await expect(phone.account.erase()).rejects.toThrow(SignerNeededError)
    expect(await ids(phone)).toEqual(['n1'])
    await settle(phone.account.erase({ signer }))
    expect(documents(A)).toEqual([])
    const again = await open()
    await write(again, 'n2')
    await settle(again.account.connect(signer))
    await wait(30)
    expect(await ids(again)).toEqual(['n2'])
  })

  test('does not reach what a device made before it got the code of an erased account', async () => {
    const phone = await open()
    await write(phone, 'n1')
    await wait(10)
    const code = await phone.account.recoveryCode()
    await settle(phone.account.erase())
    await wait(10)
    const onclose = vi.fn()
    const laptop = await open({ onclose })
    await write(laptop, 'n2')
    await laptop.account.restore(code)
    await wait(30)
    expect(onclose).not.toHaveBeenCalled()
    expect(await ids(laptop)).toEqual(['n2'])
    expect(await laptop.account.recoveryCode()).not.toBe(code)
    expect(laptop.status.get().pending).toBe(0)
  })

  test('a request that reaches a provider late does not clear a device that got the key meanwhile', async () => {
    const disk = new MemoryStorage()
    const phone = await open({ providers: [A, B], storage: new MemoryStorage(disk) })
    await write(phone, 'n1')
    await wait(10)
    const code = await phone.account.recoveryCode()
    relay(B).stop()
    await settle(phone.account.erase())
    relay(B).isUp = true
    await wait(3600)
    const onclose = vi.fn()
    const laptop = await open({ providers: [B], onclose })
    await laptop.account.restore(code)
    await write(laptop, 'n2')
    await wait(20)
    await open({ providers: [A, B], storage: new MemoryStorage(disk) })
    await wait(60)
    expect(onclose).not.toHaveBeenCalled()
    expect(await ids(laptop)).toContain('n2')
    expect(await laptop.account.recoveryCode()).not.toBe(code)
    expect(laptop.status.get().pending).toBe(0)
  })

  test('a device that missed it does not send the keys of the identity again', async () => {
    const signer = createSigner()
    const disk = new MemoryStorage()
    const phone = await open()
    const laptop = await open({ storage: new MemoryStorage(disk) })
    await settle(phone.account.connect(signer))
    await settle(laptop.account.connect(signer))
    const stored = (await disk.read(['account'])).get('account') as { identity: StoredIdentity }
    await laptop.close()
    await wait(60)
    await settle(phone.account.erase())
    expect(documents(A)).toEqual([])

    const app = 'com.example.notes'
    const identity = new IdentityKeys({ app, pubkey: signer.pubkey, stored: stored.identity, entryPoints: [A] })
    const sync = new Sync({ source: identity, relays: [A], webSocket: FakeSocket.to(relays, online(), random, 100) })
    sync.start()
    await wait(30)
    expect(sync.status.providers).toEqual([{ url: A, state: 'connected' }])
    sync.stop()
    expect(documents(A)).toEqual([])
  })

  test('an identity stops using an erased key as soon as a device learns that it was', async () => {
    const signer = createSigner()
    const providers = [A, B]
    const phone = await open({ providers })
    await write(phone, 'n1')
    await settle(phone.account.connect(signer))
    await wait(20)
    const code = await phone.account.recoveryCode()
    relay(B).stop()
    await settle(phone.account.erase())
    await phone.close()

    // Nobody can tell this one that the key it finds was erased.
    relay(A).stop()
    relay(B).isUp = true
    const laptop = await open({ providers })
    await settle(laptop.account.connect(signer))
    await wait(30)
    expect(await laptop.account.recoveryCode()).toBe(code)
    relay(A).isUp = true
    await wait(400)
    expect(await laptop.account.recoveryCode()).not.toBe(code)
    await write(laptop, 'n2')
    await wait(60)

    // Nor this one, but the list of keys remembers it.
    relay(A).stop()
    const tablet = await open({ providers })
    await settle(tablet.account.connect(signer))
    await wait(60)
    for (const db of [laptop, tablet]) {
      expect(db.status.get()).toMatchObject({ pending: 0, needsSigner: false })
      expect(await ids(db)).toContain('n2')
      expect(await db.account.recoveryCode()).not.toBe(code)
    }
    expect(await laptop.account.recoveryCode()).toBe(await tablet.account.recoveryCode())
  })

  test('a provider that is slow to answer is still asked whether a key was erased', async () => {
    setRules(A, { strangers: 'fooled' })
    const signer = createSigner()
    const providers = [A, B]
    const phone = await open({ providers })
    await settle(phone.account.connect(signer))
    await wait(20)
    const code = await phone.account.recoveryCode()
    relay(B).stop()
    await settle(phone.account.erase())
    await phone.close()
    relay(B).isUp = true

    const { signEvent } = signer
    signer.signEvent = async (event) => {
      if (event.kind === 22242) await new Promise((resolve) => setTimeout(resolve, 15_000))
      return signEvent(event)
    }
    const laptop = await open({ providers })
    await settle(laptop.account.connect(signer))
    expect(await laptop.account.recoveryCode()).not.toBe(code)
  })

  test('an erased key that comes back with an identity is not used, by any device', async () => {
    const signer = createSigner()
    const providers = [A, B]
    const phone = await open({ providers })
    await write(phone, 'n1')
    await settle(phone.account.connect(signer))
    await wait(20)
    relay(B).stop()
    const { waiting } = await settle(phone.account.erase())
    expect(waiting).toHaveLength(1)
    relay(B).isUp = true

    const [laptop, tablet] = [await open({ providers }), await open({ providers })]
    await write(laptop, 'n2')
    await write(tablet, 'n3')
    await settle(laptop.account.connect(signer))
    await wait(30)
    await settle(tablet.account.connect(signer))
    await wait(60)
    for (const db of [laptop, tablet]) {
      expect(await ids(db)).toEqual(['n2', 'n3'])
      expect(db.status.get()).toMatchObject({ pending: 0, needsSigner: false })
    }
    expect(await laptop.account.recoveryCode()).toBe(await tablet.account.recoveryCode())
  })
})

/** Its messages wait, as in a tab that the browser froze. */
class FrozenStorage extends MemoryStorage {
  isFrozen = false
  readonly #waiting: (() => void)[] = []
  override async read(keys?: readonly string[]): Promise<Entries> {
    if (this.isFrozen) await new Promise<void>((resolve) => this.#waiting.push(resolve))
    return super.read(keys)
  }
  thaw(): void {
    this.isFrozen = false
    for (const resume of this.#waiting.splice(0)) resume()
  }
}

describe('a tab that slept while another one signed out and started again', () => {
  const setUp = async () => {
    const disk = new MemoryStorage()
    const storage = new FrozenStorage(disk)
    const onclose = vi.fn()
    const first = await open({ storage: new MemoryStorage(disk) })
    const sleeping = await open({ storage, onclose })
    await write(first, 'old')
    await wait(10)
    storage.isFrozen = true
    await first.account.signOut()
    const next = await open({ storage: new MemoryStorage(disk) })
    await write(next, 'new')
    return { sleeping, storage, next, onclose, disk }
  }

  test('brings nothing to the new account', async () => {
    const { sleeping, storage, next, onclose } = await setUp()
    storage.thaw()
    await wait(1)
    await expect(write(sleeping, 'old', { a: 2 })).rejects.toThrow(ClosedError)
    await wait(30)
    expect(await ids(next)).toEqual(['new'])
    expect(onclose.mock.calls).toEqual([['signed-out']])
  })

  test('does not clear the new account', async () => {
    const { sleeping, storage, next, disk } = await setUp()
    storage.onchange = undefined
    storage.isFrozen = false
    await sleeping.account.signOut({ force: true })
    await wait(1)
    expect(await ids(next)).toEqual(['new'])
    expect([...(await disk.read()).keys()]).toContain('document:notes/new')
  })
})
