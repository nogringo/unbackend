import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { open as openDatabase, type Database, type Environment, type OpenOptions } from '../src/database.js'
import {
  ClosedError, FileUnavailableError, NoProviderError, NotAnEditorError, NotOwnerError, PendingChangesError, SpaceUnavailableError,
} from '../src/errors.js'
import { decodeInvite, encodeInvite } from '../src/invite.js'
import { SPACE_KIND } from '../src/nostr.js'
import type { Space } from '../src/space.js'
import { MemoryStorage } from '../src/storage.js'
import { expectEncrypted } from './encrypted.js'
import { FakeFileServer, fetchFrom } from './simulation/file-server.js'
import { FakeRelay, FakeSocket, type NetworkAccess, type RelayRules } from './simulation/network.js'
import { Random } from './simulation/world.js'

const [A, B, C, FILES, OTHER_FILES] = ['wss://a.example.com', 'wss://b.example.com', 'wss://c.example.com', 'https://files.example.com', 'https://other.example.com'] as const
const random = new Random(1)
let relays: Map<string, FakeRelay>
let servers: Map<string, FakeFileServer>
const opened = new Set<Database>()

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 })
  relays = new Map()
  for (const url of [A, B, C]) setRules(url, {})
  servers = new Map([FILES, OTHER_FILES].map((url) => [url, new FakeFileServer(url, { checksSignatures: true })]))
})
afterEach(async () => {
  for (const db of opened) void db.close()
  opened.clear()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
})

const setRules = (url: string, rules: RelayRules) => void relays.set(url, new FakeRelay(rules))
const relay = (url: string) => relays.get(url)!
const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000)
const online = (): NetworkAccess => ({ isOnline: true, sockets: new Set() })
const disconnect = (network: NetworkAccess) => {
  network.isOnline = false
  for (const socket of [...network.sockets]) socket.cut()
}
const slowDown = (url: string) => {
  const handle = relay(url).handle.bind(relay(url))
  relay(url).handle = (socket, text) => void setTimeout(() => handle(socket, text), 3000)
}
const stored = (url: string) => servers.get(url)!.files
const shared = (url: string) => [...relay(url).events.values()].filter(({ kind }) => kind === SPACE_KIND)

async function open(options: Partial<OpenOptions> = {}, network = online(), environment: Environment = {}): Promise<Database> {
  const db = await openDatabase(
    { app: 'com.example.notes', providers: [A], storage: new MemoryStorage(), ...options },
    { webSocket: FakeSocket.to(relays, network, random, 100), fetch: fetchFrom(servers, network, random, 100), random: () => random.next(), ...environment },
  )
  opened.add(db)
  return db
}

async function openAnother(db: Database, options: Partial<OpenOptions> = {}, network = online()): Promise<Database> {
  const other = await open(options, network)
  await other.account.restore(await db.account.recoveryCode())
  return other
}

/** Advances the time while it waits. */
async function settle<T>(promise: Promise<T>, seconds = 120): Promise<T> {
  let isDone = false
  promise.then(() => (isDone = true), () => (isDone = true))
  for (let i = 0; i < seconds * 10 && !isDone; i++) await wait(0.1)
  if (!isDone) throw new Error('It takes too long')
  return promise
}

const isSaved = async (space: Space) => {
  for (let i = 0; i < 600 && space.status.get().pending > 0; i++) await wait(0.1)
  expect(space.status.get().pending).toBe(0)
}
const read = async (space: Space, id = 'n1') => (await settle(space.collection('notes').doc(id).get()))?.data ?? null
const write = (space: Space, id = 'n1', data: object = { a: 1 }) => space.collection('notes').doc(id).set(data as any)
const memberNamed = async (space: Space, name: string) => (await space.members.all()).find((member) => member.name === name)!

/** A space of `owner`, with one more member for each role. */
async function share(owner: Database, roles: readonly ('editor' | 'viewer')[], options: Partial<OpenOptions> = {}) {
  const space = await owner.spaces.create({ name: 'Family' })
  const invites = await Promise.all(roles.map((role, i) => space.invite({ name: `${role}${i}`, role })))
  await isSaved(space)
  const members = []
  for (const invite of invites) {
    const db = await open(options)
    members.push({ db, space: await settle(db.spaces.join(invite)) })
  }
  return { space, members }
}

describe('a private space', () => {
  test('the example of docs/api.md', async () => {
    const [db, alice] = [await open(), await open()]
    const family = await db.spaces.create({ name: 'Family' })
    await family.collection('groceries').add({ text: 'Milk' })
    const invite = await family.invite({ name: 'Alice', role: 'editor' })
    await settle(family.status.whenSent())

    const joined = await settle(alice.spaces.join(invite))
    const render = vi.fn()
    joined.collection('groceries').watch((docs) => render(docs.map(({ data }) => data.text)))
    await wait(3)
    expect(render).toHaveBeenLastCalledWith(['Milk'])
    expect([joined.id, joined.name, joined.role, joined.state, joined.isPublic, joined.address]).toEqual([family.id, 'Family', 'editor', 'open', false, null])
    await joined.collection('groceries').add({ text: 'Bread' })
    await wait(2)
    expect((await family.collection('groceries').all()).map(({ data }) => data.text)).toEqual(['Milk', 'Bread'])
    expect(await family.members.all()).toEqual([
      { id: expect.any(String), name: undefined, role: 'owner', isSelf: true, hasJoined: true },
      { id: expect.any(String), name: 'Alice', role: 'editor', isSelf: false, hasJoined: true },
    ])
    const seen = (await joined.members.all()).map(({ name, role, isSelf, hasJoined }) => [name, role, isSelf, hasJoined])
    expect(seen).toHaveLength(2)
    expect(seen).toEqual(expect.arrayContaining([[undefined, 'owner', false, undefined], ['Alice', 'editor', true, undefined]]))
    expectEncrypted(shared(A))
  })

  test('can be created and used offline, and is shared later', async () => {
    const network = online()
    disconnect(network)
    const [db, alice] = [await open({}, network), await open()]
    const space = await db.spaces.create({ name: 'Family' })
    await write(space)
    const invite = await space.invite({ name: 'Alice' })
    expect(await read(space)).toEqual({ a: 1 })
    expect(space.role).toBe('owner')
    // The document, and the space with its members.
    expect([space.status.get().pending, db.status.get().pending]).toEqual([2, 2])
    await expect(settle(alice.spaces.join(invite))).rejects.toMatchObject({ name: 'SpaceUnavailableError', reason: 'missing' })

    network.isOnline = true
    await wait(60)
    await isSaved(space)
    const joined = await settle(alice.spaces.join(invite))
    await wait(1)
    expect(await read(joined)).toEqual({ a: 1 })
  })

  test('a viewer reads, and cannot write nor manage', async () => {
    const { space, members: [viewer, editor] } = await share(await open(), ['viewer', 'editor'])
    await write(space)
    await wait(3)
    expect(await read(viewer!.space)).toEqual({ a: 1 })
    expect(viewer!.space.role).toBe('viewer')
    await expect(write(viewer!.space)).rejects.toThrow(NotAnEditorError)
    await expect(viewer!.space.files.add(new Blob(['x']))).rejects.toThrow(NotAnEditorError)
    for (const { space: other } of [viewer!, editor!]) {
      await expect(other.invite()).rejects.toThrow(NotOwnerError)
      await expect(other.members.remove(space.id)).rejects.toThrow(NotOwnerError)
      await expect(other.rename('x')).rejects.toThrow(NotOwnerError)
      await expect(other.erase()).rejects.toThrow(NotOwnerError)
    }
  })

  test('an invite that was just made works, even if the provider does not have it yet', async () => {
    const [db, alice] = [await open(), await open()]
    const space = await db.spaces.create({ name: 'Family' })
    await wait(20)
    const joined = await settle(alice.spaces.join(await space.invite()))
    expect(joined.role).toBe('viewer')
  })

  test('follows its members on all their devices, and in all their tabs', async () => {
    const disk = new MemoryStorage()
    const { space, members: [alice] } = await share(await open(), ['editor'])
    await write(space)
    const laptop = await openAnother(alice!.db, { storage: disk })
    const tab = await open({ storage: new MemoryStorage(disk) })
    const onspaces = vi.fn()
    tab.spaces.watch((spaces) => onspaces(spaces.map(({ name }) => name)))
    await wait(20)
    for (const db of [laptop, tab]) {
      const [found] = await db.spaces.all()
      expect([found!.id, found!.name, found!.role]).toEqual([space.id, 'Family', 'editor'])
      expect(await read(found!)).toEqual({ a: 1 })
      expect(await db.spaces.get(space.id)).toBe(found)
    }
    expect(onspaces).toHaveBeenLastCalledWith(['Family'])

    await write((await tab.spaces.all())[0]!, 'n2')
    await wait(0.1)
    expect(await read((await laptop.spaces.all())[0]!, 'n2')).toEqual({ a: 1 })
    await wait(3)
    expect(await read(space, 'n2')).toEqual({ a: 1 })
  })

  test('is still there offline after a restart, with what was not sent', async () => {
    const [disk, network] = [new MemoryStorage(), online()]
    const { space } = await share(await open(), [])
    const db = await open({ storage: disk }, network)
    const joined = await settle(db.spaces.join(await space.invite({ role: 'editor' })))
    await write(space)
    await wait(3)
    disconnect(network)
    await write(joined, 'n2')
    await db.close()

    const reopened = await open({ storage: new MemoryStorage(disk) }, network)
    const [found] = await reopened.spaces.all()
    expect([found!.name, found!.role, await read(found!), await read(found!, 'n2')]).toEqual(['Family', 'editor', { a: 1 }, { a: 1 }])
    expect(reopened.status.get().pending).toBe(1)
    await expect(reopened.account.signOut()).rejects.toThrow(PendingChangesError)
    network.isOnline = true
    await wait(60)
    expect(await read(space, 'n2')).toEqual({ a: 1 })
    expect(reopened.status.get().pending).toBe(0)
  })

  test('someone who is removed keeps what they saw, and reads nothing else', async () => {
    const { space, members: [alice, bob] } = await share(await open(), ['editor', 'viewer'])
    await write(alice!.space)
    await wait(3)
    const onchange = vi.fn()
    alice!.space.watch(({ role, state }) => onchange(role, state))
    await space.members.remove((await memberNamed(space, 'editor0')).id)
    await write(space, 'n2')
    await wait(20)
    expect(onchange).toHaveBeenLastCalledWith(null, 'removed')
    expect(await read(alice!.space)).toEqual({ a: 1 })
    expect(await read(alice!.space, 'n2')).toBeNull()
    await expect(write(alice!.space)).rejects.toThrow(NotAnEditorError)
    expect(alice!.db.status.get().pending).toBe(0)
    expect((await space.members.all()).map(({ name }) => name)).toEqual([undefined, 'viewer1'])
    // What only she had published is still there for the others, under the seat of the owner.
    const newcomer = await open()
    const joined = await settle(newcomer.spaces.join(await space.invite()))
    await wait(3)
    for (const other of [joined, bob!.space]) expect([await read(other), await read(other, 'n2')]).toEqual([{ a: 1 }, { a: 1 }])
  })

  test('what a removed member had sent is published again before the list without them', async () => {
    const { space, members: [alice] } = await share(await open(), ['editor'])
    await write(alice!.space)
    await wait(20)
    const { id } = await memberNamed(space, 'editor0')
    const others = vi.fn()
    Object.assign(relay(A).rules, {
      refuses: ({ tags }: { tags: string[][] }) => void (tags[0]![1] === '' && others(shared(A).filter(({ pubkey, tags: [d] }) => pubkey !== id && d![1] !== '').length)),
    })
    await space.members.remove(id)
    await isSaved(space)
    expect(others.mock.calls).toEqual([[1]])
  })

  test('the relays delete what a removed member had sent, once the owner has published it', async () => {
    const { space, members: [alice] } = await share(await open(), ['editor'])
    await write(alice!.space)
    await wait(20)
    const { id } = await memberNamed(space, 'editor0')
    // Her document, and her arrival.
    expect(shared(A).filter(({ pubkey }) => pubkey === id)).toHaveLength(2)
    await alice!.db.close()
    await space.members.remove(id)
    await wait(60)
    expect(shared(A).filter(({ pubkey }) => pubkey === id)).toEqual([])
    expect(await read(space)).toEqual({ a: 1 })
  })

  test('the app opens on a list that brought back someone whose documents were already deleted, and deletes them again', async () => {
    const disk = new MemoryStorage()
    const db = await open({ storage: disk })
    const { space, members: [alice] } = await share(db, ['editor'])
    await write(alice!.space)
    await wait(20)
    const { id } = await memberNamed(space, 'editor0')
    const hers = () => shared(A).filter(({ pubkey }) => pubkey === id)
    const sent = hers()
    expect(sent).toHaveLength(2)
    const name = `space:${space.id}`
    const list = (await disk.read([name])).get(name)
    await alice!.db.close()
    await space.members.remove(id)
    await wait(60)
    expect(hers()).toEqual([])
    await db.close()

    await disk.update([], () => new Map([[name, list]]))
    for (const event of sent) relay(A).events.set(event.id, event)
    const again = await open({ storage: disk })
    await wait(60)
    expect(hers()).toEqual([])
    expect(await read((await again.spaces.get(space.id))!)).toEqual({ a: 1 })
    expect((await (await again.spaces.get(space.id))!.members.all()).map((member) => member.id)).not.toContain(id)
  })

  test('someone who is removed while the owner is offline never gets what was written after', async () => {
    const [disk, network] = [new MemoryStorage(), online()]
    const owner = await open({ storage: disk }, network)
    const { space, members: [alice] } = await share(owner, ['editor'])
    await write(space)
    await write(alice!.space, 'n2', { hers: 1 })
    await wait(20)
    const { id } = await memberNamed(space, 'editor0')
    disconnect(network)
    await write(space, 'n2', { secret: 1 })
    await space.members.remove(id)
    await write(space, 'n3', { secret: 2 })
    expect(await read(space, 'n2')).toEqual({ secret: 1 })
    await owner.close()
    const reopened = await open({ storage: new MemoryStorage(disk) }, network)
    const [found] = await reopened.spaces.all()
    network.isOnline = true
    const seen = vi.fn()
    alice!.space.collection('notes').watch((notes) => seen(JSON.stringify(notes)))
    await wait(60)
    await isSaved(found!)
    expect(alice!.space.state).toBe('removed')
    expect(JSON.stringify(seen.mock.calls)).not.toContain('secret')
    const joined = await settle((await open()).spaces.join(await found!.invite()))
    await wait(3)
    expect([await read(joined), await read(joined, 'n2'), await read(joined, 'n3')]).toEqual([{ a: 1 }, { secret: 1 }, { secret: 2 }])
  })

  test('a device of the owner that comes back late does not bring back someone who was removed', async () => {
    const [disk, network] = [new MemoryStorage(), online()]
    const phone = await open()
    const { space, members: [alice, bob] } = await share(phone, ['editor', 'editor'])
    const laptop = await openAnother(phone, { storage: disk }, network)
    await wait(20)
    disconnect(network)
    const [late] = await laptop.spaces.all()
    await late!.rename('Home')
    await write(late!, 'n2')
    await space.members.remove((await memberNamed(space, 'editor0')).id)
    await write(space, 'n1', { secret: 1 })
    await wait(30)
    network.isOnline = true
    await wait(60)
    for (const other of [space, late!, bob!.space]) {
      expect([other.name, await read(other, 'n1'), await read(other, 'n2')]).toEqual(['Home', { secret: 1 }, { a: 1 }])
      expect((await other.members.all())).toHaveLength(2)
    }
    expect([alice!.space.state, await read(alice!.space, 'n1'), await read(alice!.space, 'n2')]).toEqual(['removed', null, null])
  })

  test('one device of the owner publishes a change, not all of them', async () => {
    const lists = new Set<string>()
    setRules(A, { refuses: ({ id, tags }) => void (tags[0]![1] === '' && lists.add(id)) })
    const phone = await open()
    const { space } = await share(phone, ['editor'])
    await openAnother(phone)
    await wait(30)
    lists.clear()
    await space.rename('Home')
    await wait(30)
    expect(lists.size).toBe(1)
  })

  test.each(['slow', 'down'])('a device of the owner reads all its providers before it replaces a list it cannot explain (provider of the space: %s)', async (problem) => {
    const [disk, network] = [new MemoryStorage(), online()]
    const phone = await open({ providers: [B, C] })
    const space = await phone.spaces.create({ name: 'Family', providers: [A] })
    const laptop = await openAnother(phone, { providers: [B, C], storage: disk }, network)
    await wait(20)
    expect(await laptop.spaces.all()).toHaveLength(1)
    disconnect(network)
    relay(C).stop()
    await (await laptop.spaces.all())[0]!.rename('Home')
    const alice = await space.invite({ name: 'Alice' })
    await space.members.remove((await memberNamed(space, 'Alice')).id)
    const invite = await space.invite({ name: 'Bob' })
    await isSaved(space)
    await phone.close()
    relay(B).stop()
    relay(C).isUp = network.isOnline = true
    const listOn = () => shared(A).find(({ tags }) => tags[0]![1] === '')!.id
    const before = listOn()
    if (problem === 'down') {
      relay(A).stop()
      await wait(20)
      relay(A).isUp = true
    } else slowDown(A)
    await wait(60)
    expect(listOn()).toBe(before)
    relay(B).isUp = true
    await wait(120)
    expect((await (await laptop.spaces.all())[0]!.members.all()).map(({ name }) => name)).toEqual([undefined, 'Bob'])
    expect((await settle((await open()).spaces.join(invite))).name).toBe('Home')
    await expect(settle((await open()).spaces.join(alice))).rejects.toMatchObject({ reason: 'excluded' })
  })

  test('a device of the owner that starts reads every relay of a space before it sends a list to one of them', async () => {
    const [disk, network] = [new MemoryStorage(), online()]
    const phone = await open({ providers: [B, C] })
    const space = await phone.spaces.create({ name: 'Family', providers: [A, C] })
    await space.invite({ name: 'Alice' })
    const laptop = await openAnother(phone, { providers: [B, C], storage: disk }, network)
    await wait(20)
    disconnect(network)
    relay(C).stop()
    await space.members.remove((await memberNamed(space, 'Alice')).id)
    await isSaved(space)
    await phone.close()
    await wait(60)
    await (await laptop.spaces.all())[0]!.rename('Home')
    await laptop.close()
    relay(B).stop()
    relay(C).isUp = network.isOnline = true
    slowDown(A)
    const listOnC = () => shared(C).find(({ tags }) => tags[0]![1] === '')!.id
    const before = listOnC()
    await open({ providers: [B, C], storage: new MemoryStorage(disk) }, network)
    await wait(60)
    expect(listOnC()).toBe(before)
    relay(B).isUp = true
    await wait(5 * 60)
    expect(listOnC()).not.toBe(before)
  })

  test.each(['is down', 'refuses at first'])('any device of the owner cleans what removed members had sent, even if a provider %s', async (problem) => {
    const phone = await open({ providers: [A, B] })
    const { space, members: [alice] } = await share(phone, ['editor'], { providers: [A, B] })
    const laptop = await openAnother(phone, { providers: [A, B] })
    await write(alice!.space)
    await wait(30)
    const { id } = await memberNamed(space, 'editor0')
    const hers = (url: string) => shared(url).filter(({ pubkey }) => pubkey === id)
    expect([hers(A).length, hers(B).length]).toEqual([2, 2])
    let isRefusing = true
    if (problem === 'is down') relay(B).stop()
    else Object.assign(relay(B).rules, { refuses: ({ kind }: { kind: number }) => (isRefusing && kind === 5 ? 'blocked: not now' : undefined) })
    await space.members.remove(id)
    await isSaved(space)
    await wait(15)
    expect(hers(A)).toHaveLength(2)
    await phone.close()
    await wait(60)
    expect([hers(A).length, hers(B).length]).toEqual([0, 2])
    relay(B).isUp = true
    isRefusing = false
    await wait(12 * 60)
    expect(hers(B)).toEqual([])
    expect(await read((await laptop.spaces.all())[0]!)).toEqual({ a: 1 })
  })

  test('the owner changes roles and names, from any device', async () => {
    const phone = await open()
    const { space, members: [alice] } = await share(phone, ['viewer'])
    const laptop = await openAnother(phone)
    await wait(20)
    const [other] = await laptop.spaces.all()
    expect(other!.role).toBe('owner')
    const { id } = await memberNamed(other!, 'viewer0')
    await other!.members.update(id, { role: 'editor', name: 'Alice' })
    await other!.rename('Home')
    await wait(20)
    expect([alice!.space.role, alice!.space.name, space.name]).toEqual(['editor', 'Home', 'Home'])
    expect((await space.members.all())[1]).toMatchObject({ name: 'Alice', role: 'editor' })
    await write(alice!.space)
    await wait(3)
    expect(await read(space)).toEqual({ a: 1 })
    const self = (await space.members.all()).find(({ isSelf }) => isSelf)!
    await expect(space.members.remove(self.id)).rejects.toThrow('always has a seat')
    await expect(space.members.update(self.id, { role: 'viewer' })).rejects.toThrow('always has a seat')
  })

  test('the owner sees who uses an invite, on all their devices, and can send it again', async () => {
    const [disk, network] = [new MemoryStorage(), online()]
    const phone = await open()
    const space = await phone.spaces.create({ name: 'Family' })
    const [first] = [await space.invite({ name: 'Alice', role: 'editor' }), await space.invite({ name: 'Bob' })]
    await isSaved(space)
    const laptop = await open({ storage: disk }, network)
    await laptop.account.restore(await phone.account.recoveryCode())
    await wait(10)
    const other = (await laptop.spaces.get(space.id))!
    const joined = async (from: Space) => (await from.members.all()).filter(({ isSelf }) => !isSelf).map(({ name, hasJoined }) => `${name} ${hasJoined}`).sort()
    expect(await joined(other)).toEqual(['Alice false', 'Bob false'])
    const [alice, bob] = [await memberNamed(space, 'Alice'), await memberNamed(space, 'Bob')]
    expect(await space.members.getInvite(alice.id)).toBe(first)

    const seen = vi.fn()
    space.watch(() => seen())
    await wait(1)
    seen.mockClear()
    const hers = await settle((await open()).spaces.join(await other.members.getInvite(alice.id)))
    await wait(5)
    for (const device of [space, other]) expect(await joined(device)).toEqual(['Alice true', 'Bob false'])
    expect(seen).toHaveBeenCalled()
    // A viewer writes nothing else.
    const his = await settle((await open()).spaces.join(await space.members.getInvite(bob.id)))
    await wait(30)
    for (const device of [space, other]) expect(await joined(device)).toEqual(['Alice true', 'Bob true'])
    expect(his.role).toBe('viewer')

    await laptop.close()
    disconnect(network)
    const again = await open({ storage: disk }, network)
    expect(await joined((await again.spaces.get(space.id))!)).toEqual(['Alice true', 'Bob true'])

    const { id: self } = (await space.members.all()).find(({ isSelf }) => isSelf)!
    await expect(space.members.getInvite(self)).rejects.toThrow(TypeError)
    await expect(hers.members.getInvite(bob.id)).rejects.toThrow(NotOwnerError)
    await space.members.remove(bob.id)
    await expect(space.members.getInvite(bob.id)).rejects.toThrow('Nobody has this seat')
  })

  test('whenSent waits until a provider has everything, and fails if the app closes first', async () => {
    const network = online()
    disconnect(network)
    const [db, alice] = [await open({}, network), await open()]
    const space = await db.spaces.create({ name: 'Family' })
    const invite = await space.invite({ name: 'Alice' })
    const done = vi.fn()
    void Promise.all([space.status.whenSent(), db.status.whenSent()]).then(done)
    await wait(60)
    expect(done).not.toHaveBeenCalled()
    network.isOnline = true
    await wait(60)
    expect(done).toHaveBeenCalled()
    await settle(alice.spaces.join(invite))

    disconnect(network)
    await write(space)
    const ends = [space.status.whenSent(), db.status.whenSent()].map((end) => expect(end).rejects.toThrow(ClosedError))
    await db.close()
    await Promise.all(ends)
  })

  test('a relay can refuse to say who joined', async () => {
    setRules(A, { refuses: ({ kind, content }) => (kind === SPACE_KIND && content === '' ? 'blocked: empty' : undefined) })
    const { space, members: [alice] } = await share(await open(), ['editor'])
    await write(alice!.space)
    await settle(alice!.space.status.whenSent())
    await wait(30)
    for (const { status } of [space, alice!.space]) expect(status.get()).toEqual({ pending: 0, connection: 'online', providers: [{ url: A, state: 'connected' }] })
    expect(await read(space)).toEqual({ a: 1 })
    expect((await memberNamed(space, 'editor0')).hasJoined).toBe(false)
  })

  test('the status covers the relays of the user and those of their spaces', async () => {
    relay(B).stop()
    const [here, there] = [await open({ providers: [A] }), await open({ providers: [B] })]
    const space = await here.spaces.create({ name: 'Family', providers: [B] })
    const other = await there.spaces.create({ name: 'Family', providers: [A] })
    await wait(60)
    // Its documents are on A, and its members look at B.
    expect([space.status.get(), here.status.get()]).toMatchObject([{ pending: 1, connection: 'offline' }, { pending: 1, connection: 'online' }])
    // The other way round, nothing tells the devices of the owner that it exists.
    expect(other.status.get().connection).toBe('online')
    expect(there.status.get()).toMatchObject({ pending: 1, connection: 'online' })
    relay(B).isUp = true
    await settle(Promise.all([here, there].map(({ status }) => status.whenSent())), 400)
  })

  test('says whether it is online, and counts what the user did', async () => {
    const network = online()
    const db = await open({ providers: [A, FILES] }, network)
    expect(db.status.get()).toMatchObject({ connection: 'connecting', pending: 0 })
    await wait(2)
    expect(db.status.get()).toMatchObject({ connection: 'online', pending: 0 })
    disconnect(network)
    await wait(2)
    expect(db.status.get()).toMatchObject({ connection: 'offline', pending: 0 })
    const space = await db.spaces.create({ name: 'Family' })
    expect([space.status.get().connection, db.status.get().pending]).toEqual(['connecting', 1])
    for (const id of ['n1', 'n2', 'n3']) await write(space, id)
    await space.invite({ name: 'Alice' })
    await space.rename('Home')
    await wait(5)
    expect(space.status.get()).toMatchObject({ connection: 'offline', pending: 4 })
    expect(db.status.get()).toMatchObject({ connection: 'offline', pending: 4 })
    await db.collection('notes').add({ mine: true })
    await db.providers.set([A, B])
    expect(db.status.get().pending).toBe(6)
    network.isOnline = true
    await settle(db.status.whenSent(), 400)
    expect([space.status.get().connection, db.status.get().connection]).toEqual(['online', 'online'])
    expect((await open({ providers: [] })).status.get()).toMatchObject({ connection: 'idle', pending: 0 })
  })

  test('a second invite gives more rights, never less', async () => {
    const db = await open()
    const space = await db.spaces.create({ name: 'Family' })
    const [viewer, editor] = [await space.invite({ role: 'viewer' }), await space.invite({ role: 'editor' })]
    await isSaved(space)
    await write(space)
    const alice = await open()
    const joined = await settle(alice.spaces.join(viewer))
    await wait(3)
    expect(await settle(alice.spaces.join(editor))).toBe(joined)
    expect([joined.role, await read(joined)]).toEqual(['editor', { a: 1 }])
    await write(joined, 'n2')
    await settle(alice.spaces.join(viewer))
    expect(joined.role).toBe('editor')
    await wait(3)
    expect(await read(space, 'n2')).toEqual({ a: 1 })
    expect(await db.spaces.join(editor)).toBe(space)
    expect(space.role).toBe('owner')
  })

  test('moves to other providers, where the members follow', async () => {
    const disk = new MemoryStorage()
    const away = online()
    const { space, members: [alice] } = await share(await open(), ['editor'])
    const db = await open({ storage: disk, providers: [B] }, away)
    const bob = await settle(db.spaces.join(await space.invite({ role: 'editor' })))
    await write(alice!.space)
    await wait(3)
    disconnect(away)
    await space.providers.set([C])
    await wait(60)
    expect(alice!.space.providers.get()).toEqual([C])
    await write(space, 'n2')
    await wait(20)
    expect(await read(alice!.space, 'n2')).toEqual({ a: 1 })

    // This one learns it later, from the former provider.
    await write(bob, 'n3')
    away.isOnline = true
    await wait(5 * 60)
    expect(bob.providers.get()).toEqual([C])
    expect([await read(bob, 'n2'), await read(space, 'n3')]).toEqual([{ a: 1 }, { a: 1 }])
    relay(A).stop()
    const laptop = await openAnother(db, { providers: [B] })
    await wait(20)
    const [found] = await laptop.spaces.all()
    expect(await read(found!)).toEqual({ a: 1 })
    expect(shared(C).length).toBeGreaterThan(3)
  })

  test('an invite sent before a change of providers still works, and erasing asks every provider', async () => {
    const owner = await open()
    const { space } = await share(owner, [])
    await write(space)
    const invites = [await space.invite({ role: 'editor' }), await space.invite()]
    await isSaved(space)
    for (const url of [B, C]) {
      await space.providers.set([url])
      await wait(60)
    }
    await space.rename('Moved')
    await wait(60)
    relay(B).stop()
    const joined = await settle((await open()).spaces.join(invites[0]!))
    await wait(3)
    expect([joined.name, joined.providers.get(), await read(joined)]).toEqual(['Moved', [C], { a: 1 }])
    relay(B).isUp = true
    const laptop = await openAnother(owner)
    await wait(30)
    expect(await settle((await laptop.spaces.all())[0]!.erase())).toEqual({ erased: expect.arrayContaining([A, B, C]), waiting: [] })
    for (const url of [A, B, C]) expect(shared(url)).toEqual([])
    await expect(settle((await open()).spaces.join(invites[1]!))).rejects.toThrow(SpaceUnavailableError)
  })

  test('leaving forgets the space on all the devices of the member', async () => {
    const [disk, network] = [new MemoryStorage(), online()]
    const { space } = await share(await open(), [])
    const phone = await open({ storage: disk }, network)
    const joined = await settle(phone.spaces.join(await space.invite({ role: 'editor' })))
    const laptop = await openAnother(phone)
    await wait(20)
    expect(await laptop.spaces.all()).toHaveLength(1)
    disconnect(network)
    await write(joined)
    await expect(joined.leave()).rejects.toThrow(PendingChangesError)
    network.isOnline = true
    await wait(60)
    await joined.leave()
    expect(() => joined.name).toThrow(ClosedError)
    expect(await phone.spaces.all()).toEqual([])
    await wait(20)
    expect(await laptop.spaces.all()).toEqual([])
    expect([...(await disk.read()).keys()].filter((name) => name.startsWith('space:'))).toEqual([])
    await expect(space.leave()).rejects.toThrow('erase it instead')
    expect(await read(space)).toEqual({ a: 1 })
  })

  test('erasing leaves nothing on the providers, and the members keep their copy', async () => {
    setRules(B, { vanishes: true })
    const db = await open({ providers: [A, B] })
    const { space, members: [alice] } = await share(db, ['editor'])
    const laptop = await openAnother(db, { providers: [A, B] })
    await write(alice!.space)
    await write(space, 'n2')
    await wait(30)
    expect(await laptop.spaces.all()).toHaveLength(1)
    expect(await settle(space.erase())).toEqual({ erased: [A, B], waiting: [] })
    await wait(30)
    for (const url of [A, B]) expect(shared(url)).toEqual([])
    expect([alice!.space.state, alice!.space.role, await read(alice!.space), await read(alice!.space, 'n2')]).toEqual(['closed', null, { a: 1 }, { a: 1 }])
    await expect(write(alice!.space)).rejects.toThrow(NotAnEditorError)
    for (const other of [db, laptop]) expect(await other.spaces.all()).toEqual([])
    await alice!.space.leave()
    expect(await alice!.db.spaces.all()).toEqual([])
  })

  test('a provider that cannot be reached is asked again later to erase the space', async () => {
    const disk = new MemoryStorage()
    const db = await open({ providers: [A, B], storage: disk })
    const { space, members: [alice] } = await share(db, ['editor'], { providers: [A, B] })
    await write(alice!.space)
    await wait(20)
    await alice!.db.close()
    relay(B).stop()
    expect(await settle(space.erase())).toEqual({ erased: [A], waiting: [{ url: B, reason: expect.any(String) }] })
    relay(B).isUp = true
    expect(shared(B).length).toBeGreaterThan(0)
    await wait(6 * 60)
    expect(shared(B)).toEqual([])
    expect([...(await disk.read()).keys()].filter((name) => /^(space:|erasures)/.test(name))).toEqual([])
  })

  test('erasing the account erases the spaces of the user, not those of the others', async () => {
    const [db, other] = [await open(), await open()]
    const { members: [alice] } = await share(db, ['editor'])
    const elsewhere = await other.spaces.create({ name: 'Elsewhere' })
    const joined = await settle(db.spaces.join(await elsewhere.invite({ role: 'editor' })))
    await write(joined)
    await wait(20)
    expect(await settle(db.account.erase())).toEqual({ erased: [A], waiting: [] })
    await wait(20)
    expect(alice!.space.state).toBe('closed')
    expect(await read(elsewhere)).toEqual({ a: 1 })
    expect(new Set(shared(A).map(({ pubkey }) => pubkey)).size).toBeLessThanOrEqual(3)
  })

  test('what is stored for a space is deleted only if the user left it', async () => {
    const disk = new MemoryStorage()
    const { space } = await share(await open(), [])
    const db = await open({ storage: disk })
    const joined = await settle(db.spaces.join(await space.invite({ role: 'editor' })))
    await write(joined)
    await wait(1)
    const entries = [...(await disk.read())].filter(([name]) => name.startsWith('space:'))
    expect(entries.length).toBeGreaterThan(2)
    await joined.leave({ force: true })
    await wait(1)
    const names = async () => [...(await disk.read()).keys()].filter((name) => name.startsWith('space:'))
    expect(await names()).toEqual([])

    // Another tab stores it too late. For the second one, the document of the user is not there yet.
    const unknown = entries.map(([name, entry]) => [name.replace(space.id, 'ab'.repeat(32)), entry] as const)
    await disk.update([], () => new Map([...entries, ...unknown]))
    await open({ storage: new MemoryStorage(disk) })
    await wait(1)
    expect((await names()).sort()).toEqual(unknown.map(([name]) => name).sort())
  })

  test('an edit made just before the space leaves the device is not announced as saved', async () => {
    const storage = new MemoryStorage()
    const { space } = await share(await open(), [])
    const db = await open({ storage })
    const joined = await settle(db.spaces.join(await space.invite({ role: 'editor' })))
    await wait(1)
    const [update, gate] = [storage.update.bind(storage), Promise.withResolvers<void>()]
    storage.update = async (...args) => (await gate.promise, update(...args))
    const edit = write(joined)
    edit.catch(() => {})
    await wait(0.1)
    const left = joined.leave({ force: true })
    gate.resolve()
    await expect(edit).rejects.toThrow(ClosedError)
    await left
  })

  test('an edit made while the app closes is never announced as saved if it is not', async () => {
    const disk = new MemoryStorage()
    const db = await open({ storage: disk })
    const space = await db.spaces.create({ name: 'Family' })
    const results: Promise<unknown>[] = []
    const notes = space.collection('notes')
    const edit = (id: string) => results.push(notes.doc(id).set({ a: 1 }).then(() => id, () => undefined))
    edit('a')
    const closing = db.close()
    for (let i = 0; i < 60; i++) {
      edit(`n${i}`)
      await Promise.resolve()
    }
    await closing
    const saved = (await Promise.all(results)).filter((id) => id !== undefined)
    expect(saved).toContain('a')
    const [found] = await (await open({ storage: new MemoryStorage(disk) })).spaces.all()
    expect((await found!.collection('notes').all()).map(({ id }) => id)).toEqual(expect.arrayContaining(saved))
  })

  test('joining again after the disk was full waits until the space is stored', async () => {
    const [disk, network] = [new MemoryStorage(), online()]
    const storage = new MemoryStorage(disk)
    const { space } = await share(await open(), [])
    const invite = await space.invite({ role: 'editor' })
    const db = await open({ storage }, network)
    await isSaved(space)
    const update = storage.update.bind(storage)
    storage.update = () => Promise.reject(new Error('the disk is full'))
    for (let i = 0; i < 2; i++) await expect(settle(db.spaces.join(invite))).rejects.toThrow('the disk is full')
    storage.update = update
    await settle(db.spaces.join(invite))
    expect([...(await disk.read()).keys()]).toContain(`space:${space.id}`)
  })

  test('says why it cannot be joined', async () => {
    const db = await open()
    const { space } = await share(await open(), [])
    const invite = await space.invite({ name: 'Alice' })
    await isSaved(space)
    await expect(db.spaces.join('nothing')).rejects.toThrow('not an invite')
    await expect(settle(db.spaces.join(encodeInvite({ ...decodeInvite(invite), providers: ['wss://b.example.com'] })))).rejects.toMatchObject({ reason: 'missing' })
    await space.members.remove((await memberNamed(space, 'Alice')).id)
    await isSaved(space)
    await expect(settle(db.spaces.join(invite))).rejects.toMatchObject({ reason: 'excluded' })
    relay(A).stop()
    await expect(settle(db.spaces.join(invite))).rejects.toThrow(NoProviderError)
    relay(A).isUp = true
    await settle(space.erase())
    await expect(settle(db.spaces.join(invite))).rejects.toThrow(SpaceUnavailableError)
    expect(await db.spaces.all()).toEqual([])
    await expect((await open({ providers: [] })).spaces.create({ name: 'x' })).rejects.toThrow(NoProviderError)
  })
})

describe('a public space', () => {
  const create = async (db: Database) => {
    const blog = await db.spaces.create({ name: 'My blog', public: true })
    await blog.collection('posts').doc('hello').set({ title: 'Hello' })
    await isSaved(blog)
    return blog
  }
  const title = async (space: Space, id = 'hello') => (await settle(space.collection('posts').doc(id).get()))?.data.title

  test('anyone can read it, and downloads only what they read', async () => {
    const [db, visitor] = [await open(), await open()]
    const blog = await create(db)
    await blog.collection('drafts').add({ title: 'Later' })
    await wait(20)
    const visited = await settle(visitor.spaces.open(blog.address!))
    expect([visited.name, visited.role, visited.state, visited.isPublic]).toEqual(['My blog', null, 'open', true])
    expect(await title(visited)).toBe('Hello')
    expect(await title(visited, 'nothing')).toBeUndefined()
    await expect(write(visited)).rejects.toThrow(NotAnEditorError)
    await expect(visited.members.remove('x')).rejects.toThrow(NotOwnerError)
    expect(await visitor.spaces.all()).toEqual([])
    await wait(60)
    // Nothing is followed anymore: the visitor is gone.
    expect([...relay(A).sockets].filter(({ subscriptions }) => [...subscriptions.values()].some((filter) => filter['#d'] ?? filter['#c']))).toEqual([])
    const [readAgain] = [visited.collection('drafts')]
    expect(await settle(readAgain.all())).toHaveLength(1)
  })

  test('a visitor knows who owns it, and is idle when nothing is read', async () => {
    const [db, visitor] = [await open(), await open()]
    const blog = await db.spaces.create({ name: 'Blog', public: true })
    await blog.invite({ name: 'Alice' })
    await write(blog)
    await settle(blog.status.whenSent())
    const visited = await settle(visitor.spaces.open(blog.address!))
    expect(visited.status.get().connection).toBe('idle')
    const seen: string[] = []
    visited.status.watch(({ connection }) => void (seen.at(-1) !== connection && seen.push(connection)))
    await wait(1)
    const owner = (await blog.members.all()).find(({ isSelf }) => isSelf)!.id
    expect((await visited.members.all()).map(({ id, role }) => [id === owner, role]).sort()).toEqual([[false, 'editor'], [true, 'owner']])
    const stop = visited.collection('notes').watch(() => {})
    expect(visited.status.get().connection).toBe('connecting')
    await wait(2)
    expect(visited.status.get().connection).toBe('online')
    stop()
    await wait(1)
    expect(seen).toEqual(['idle', 'connecting', 'online', 'idle'])
  })

  test('a visitor sees the changes of what they watch', async () => {
    const [db, visitor] = [await open(), await open()]
    const blog = await create(db)
    const visited = await settle(visitor.spaces.open(blog.address!))
    const [render, missing] = [vi.fn(), vi.fn()]
    const stop = visited.collection('posts').watch((posts) => render(posts.map(({ data }) => data.title)))
    visited.collection('posts').doc('later').watch(missing)
    await wait(3)
    expect(render.mock.calls).toEqual([[['Hello']]])
    expect(missing.mock.calls).toEqual([[null]])
    await blog.collection('posts').doc('later').set({ title: 'Later' })
    await wait(3)
    expect(render).toHaveBeenLastCalledWith(['Hello', 'Later'])
    expect(missing).toHaveBeenLastCalledWith({ id: 'later', data: { title: 'Later' } })
    stop()
    await blog.collection('posts').doc('hello').set({ title: 'Changed' })
    await wait(3)
    expect(render).toHaveBeenLastCalledWith(['Hello', 'Later'])
  })

  test('a visitor keeps a copy of what they read, and is told when nothing can be reached', async () => {
    const [disk, network] = [new MemoryStorage(), online()]
    const blog = await create(await open())
    const visitor = await open({ storage: disk }, network)
    await title(await settle(visitor.spaces.open(blog.address!)))
    await wait(1)
    await visitor.close()
    network.isOnline = false
    const reopened = await open({ storage: new MemoryStorage(disk) }, network)
    const visited = await settle(reopened.spaces.open(blog.address!))
    expect([visited.name, await title(visited)]).toEqual(['My blog', 'Hello'])
    await expect(title(visited, 'other')).rejects.toThrow(NoProviderError)
    await visited.leave()
    await wait(1)
    expect([...(await disk.read()).keys()].filter((name) => name.startsWith('visit:'))).toEqual([])
    await expect(settle(reopened.spaces.open(blog.address!))).rejects.toThrow(NoProviderError)
  })

  test('takes the latest edit, whichever provider has it', async () => {
    const [db, network] = [await open({ providers: [A, B] }), online()]
    const blog = await create(db)
    await wait(20)
    relay(A).stop()
    await blog.collection('posts').doc('hello').set({ title: 'Newer' })
    await wait(20)
    const address = blog.address!
    await db.close()
    relay(A).isUp = true
    const visited = await settle((await open({}, network)).spaces.open(address))
    expect(await title(visited)).toBe('Newer')
    relay(B).stop()
    expect(await title(visited)).toBe('Newer')
  })

  test('is read from a provider that first pretends to have nothing', async () => {
    setRules(A, { strangers: 'fooled' })
    const blog = await create(await open())
    await wait(20)
    const visited = await settle((await open()).spaces.open(blog.address!))
    expect(await title(visited)).toBe('Hello')
  })

  test('is found with an address that names a former provider', async () => {
    const [db, visitor] = [await open(), await open({ storage: new MemoryStorage() })]
    const blog = await create(db)
    const address = blog.address!
    const known = await settle(visitor.spaces.open(address))
    expect(await title(known)).toBe('Hello')
    await wait(60)
    await blog.providers.set([B])
    await wait(60)
    await blog.collection('posts').doc('hello').set({ title: 'Moved' })
    await wait(20)
    for (const visited of [known, await settle((await open()).spaces.open(address))]) expect(await title(visited)).toBe('Moved')
  })

  test('is found with a new address, when the copy on the device names providers that are gone', async () => {
    const [db, disk] = [await open({ providers: [B] }), new MemoryStorage()]
    const blog = await create(db)
    const visitor = await open({ storage: disk })
    expect(await title(await settle(visitor.spaces.open(blog.address!)))).toBe('Hello')
    await wait(1)
    await visitor.close()
    await blog.providers.set([C])
    await blog.collection('posts').doc('hello').set({ title: 'Moved' })
    await wait(60)
    relay(B).stop()
    const visited = await settle((await open({ storage: new MemoryStorage(disk) })).spaces.open(blog.address!))
    expect(await title(visited)).toBe('Moved')
  })

  test('has other editors, whose names are not published', async () => {
    const [db, alice, visitor] = [await open(), await open(), await open()]
    const blog = await create(db)
    const joined = await settle(alice.spaces.join(await blog.invite({ name: 'Alice' })))
    expect([joined.role, joined.isPublic, joined.address]).toEqual(['editor', true, blog.address])
    await joined.collection('posts').doc('hers').set({ title: 'Mine' })
    await wait(3)
    const visited = await settle(visitor.spaces.open(blog.address!))
    expect((await settle(visited.collection('posts').all())).map(({ data }) => data.title)).toEqual(['Hello', 'Mine'])
    expect(JSON.stringify(shared(A))).not.toContain('Alice')
    expect(await alice.spaces.open(blog.address!)).toBe(joined)
    await expect(blog.invite({ role: 'viewer' })).rejects.toThrow('already read')
    for (const wrong of ['nothing', blog.address!.slice(0, -1), await visitor.account.recoveryCode()]) {
      await expect(visitor.spaces.open(wrong)).rejects.toThrow('not the address of a public space')
    }
  })

  test('refuses files whose key everyone could read', async () => {
    const db = await open({ providers: [A, FILES] })
    const blog = await create(db)
    const secret = await db.files.add(new Blob(['secret']))
    await expect(blog.collection('posts').doc('x').set({ cover: secret } as any)).rejects.toThrow('everyone could read its key')
  })
})

describe('files of a space', () => {
  const picture = (text = 'a picture') => new File([text], 'cat.png', { type: 'image/png' })

  test('reach the members, and only them', async () => {
    const { space, members: [alice, bob] } = await share(await open({ providers: [A, FILES] }), ['editor', 'viewer'], { providers: [A] })
    const photo = await space.files.add(picture())
    await write(space, 'n1', { photo })
    await isSaved(space)
    await wait(2)
    for (const { space: other } of [alice!, bob!]) {
      const found = (await read(other))!.photo as unknown as typeof photo
      expect(await (await settle(other.files.get(found))).text()).toBe('a picture')
    }
    expect(stored(FILES).size).toBe(1)
    expect(JSON.stringify([...stored(FILES).values()].map(({ blob }) => Buffer.from(blob).toString()))).not.toContain('a picture')
    // The seat signs, not the account.
    const hers = await alice!.space.files.add(picture('hers'))
    await write(alice!.space, 'n2', { photo: hers })
    await isSaved(alice!.space)
    expect(stored(FILES).size).toBe(2)
  })

  test('are deleted with the space, whoever added them', async () => {
    const { space, members: [alice] } = await share(await open({ providers: [A, FILES] }), ['editor'], { providers: [A] })
    await write(alice!.space, 'n1', { photo: await alice!.space.files.add(picture()) })
    await write(space, 'n2', { photo: await space.files.add(picture('other')) })
    for (const { status } of [alice!.space, space]) while (status.get().pending > 0) await wait(1)
    await wait(20)
    expect(stored(FILES).size).toBe(2)
    expect(await settle(space.erase())).toEqual({ erased: [A, FILES], waiting: [] })
    expect(stored(FILES).size).toBe(0)
  })

  test('are public in a public space', async () => {
    const [db, visitor] = [await open({ providers: [A, FILES] }), await open()]
    const blog = await db.spaces.create({ name: 'Blog', public: true })
    const cover = await blog.files.add(picture())
    await blog.collection('posts').doc('hello').set({ cover })
    await isSaved(blog)
    expect(blog.files.url(cover)).toBe(`${FILES}/${cover.$file.sha256}`)
    const visited = await settle(visitor.spaces.open(blog.address!))
    const post = await settle(visited.collection('posts').doc('hello').get())
    expect(await (await settle(visited.files.get(post!.data.cover as unknown as typeof cover))).text()).toBe('a picture')
    stored(FILES).clear()
    await wait(1)
    const other = await settle((await open()).spaces.open(blog.address!))
    await expect(settle(other.files.get(cover))).rejects.toThrow(FileUnavailableError)
  })
})
