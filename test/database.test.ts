import { nsecEncode } from 'nostr-tools/nip19'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest'
import { open as openDatabase, type Database, type OpenOptions } from '../src/database.js'
import type { Snapshot } from '../src/collection.js'
import { ClosedError, DocumentNotFoundError, PendingChangesError } from '../src/errors.js'
import { decodeRecoveryCode, encodeRecoveryCode } from '../src/keys.js'
import { MemoryStorage } from '../src/storage.js'
import { VANISH_KIND } from '../src/nostr.js'
import { FakeRelay, FakeSocket, type NetworkAccess } from './simulation/network.js'
import { Random } from './simulation/world.js'

type Note = { title: string; body?: string; pinned?: boolean }

const URL = 'wss://relay.example.com'
const random = new Random(1)
let relay: FakeRelay
const opened = new Set<Database>()

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 })
  relay = new FakeRelay()
})
afterEach(async () => {
  for (const db of opened) void db.close()
  opened.clear()
  vi.useRealTimers()
})

const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000)
const online = (): NetworkAccess => ({ isOnline: true, sockets: new Set() })
const offline = (): NetworkAccess => ({ isOnline: false, sockets: new Set() })

async function open(options: Partial<OpenOptions> = {}, network = online()): Promise<Database> {
  const db = await openDatabase(
    { app: 'com.example.notes', providers: [URL], storage: new MemoryStorage(), ...options },
    { webSocket: FakeSocket.to(new Map([[URL, relay]]), network, random, 100), random: () => random.next() },
  )
  opened.add(db)
  return db
}

const titles = (snapshots: readonly Snapshot<Note>[]) => snapshots.map(({ data }) => data.title)

describe('documents', () => {
  test('the example of docs/api.md', async () => {
    const db = await open()
    const notes = db.collection<Note>('notes')
    const note = await notes.add({ title: 'Groceries', body: '' })
    await note.update({ body: 'Milk', pinned: true })
    await note.update({ pinned: undefined })
    expect(await note.get()).toEqual({ id: note.id, data: { title: 'Groceries', body: 'Milk' } })
    expect(await notes.all()).toEqual([await note.get()])
    expectTypeOf(await notes.all()).toEqualTypeOf<Snapshot<Note>[]>()

    const settings = db.collection('settings').doc('main')
    expect(await settings.get()).toBeNull()
    await settings.set({ theme: 'dark', language: 'fr' })
    await settings.set({ theme: 'light' })
    expect(await settings.get()).toEqual({ id: 'main', data: { theme: 'light' } })

    await note.delete()
    await note.delete()
    expect(await note.get()).toBeNull()
    expect(await notes.all()).toEqual([])
    await expect(note.update({ title: 'Food' })).rejects.toThrow(DocumentNotFoundError)
  })

  test('are listed in the order they were created', async () => {
    const notes = (await open()).collection<Note>('notes')
    for (const title of ['one', 'two', 'three']) await notes.add({ title })
    await wait(1)
    await notes.doc('a').set({ title: 'four' })
    expect(titles(await notes.all())).toEqual(['one', 'two', 'three', 'four'])
  })

  test('invalid names and values are refused', async () => {
    const db = await open()
    for (const name of ['', '$unbackend', 'a/b', 'é']) expect(() => db.collection(name)).toThrow(TypeError)
    expect(() => db.collection('notes').doc('')).toThrow(TypeError)
    await expect(db.collection<{ at: Date }>('notes').add({ at: new Date() })).rejects.toThrow(TypeError)
    expect(await db.collection('notes').all()).toEqual([])
    await expect(open({ app: '' })).rejects.toThrow(TypeError)
    await expect(open({ providers: ['ftp://relay.example.com'] })).rejects.toThrow(TypeError)
  })
})

describe('watching', () => {
  test('gives the content, then each change made here, once', async () => {
    const notes = (await open()).collection<Note>('notes')
    await notes.doc('a').set({ title: 'one' })
    const onnotes = vi.fn()
    const onnote = vi.fn()
    const stop = notes.watch((all) => onnotes(titles(all)))
    notes.doc('b').watch((note) => onnote(note?.data.title))
    expect(onnotes).not.toHaveBeenCalled()
    await wait(0)
    await notes.doc('b').set({ title: 'two' })
    await notes.doc('b').set({ title: 'two' })
    await notes.doc('a').delete()
    expect(onnotes.mock.calls).toEqual([[['one']], [['one', 'two']], [['two']]])
    expect(onnote.mock.calls).toEqual([[undefined], ['two']])
    await wait(20)
    expect(onnotes).toHaveBeenCalledTimes(3)
    stop()
    await notes.doc('b').delete()
    expect(onnotes).toHaveBeenCalledTimes(3)
    expect(onnote).toHaveBeenLastCalledWith(undefined)
  })

  test('changes from other devices arrive in groups', async () => {
    const phone = await open()
    const laptop = await open()
    await laptop.account.restore(await phone.account.recoveryCode())
    const calls: number[] = []
    laptop.collection('notes').watch((all) => calls.push(all.length))
    await wait(5)
    await Promise.all(Array.from({ length: 200 }, (_, i) => phone.collection('notes').add({ i })))
    await wait(20)
    expect(calls[0]).toBe(0)
    expect(calls.at(-1)).toBe(200)
    expect(calls.length).toBeLessThan(60)
  })

  test('a callback that fails does not stop the others', async () => {
    const onuncaught = vi.fn()
    const listeners = process.listeners('uncaughtException')
    process.removeAllListeners('uncaughtException')
    process.on('uncaughtException', onuncaught)
    const notes = (await open()).collection<Note>('notes')
    const second = vi.fn()
    notes.watch(() => {
      throw new Error('mistake')
    })
    notes.watch(second)
    await wait(1)
    process.removeListener('uncaughtException', onuncaught)
    for (const listener of listeners) process.on('uncaughtException', listener)
    expect(second).toHaveBeenCalledOnce()
    expect(onuncaught.mock.calls.map(([error]) => error.message)).toEqual(['mistake'])
  })
})

describe('the device', () => {
  test('keeps everything when the app is closed, and sends what was not sent', async () => {
    const disk = new MemoryStorage()
    const first = await open({ storage: new MemoryStorage(disk) }, offline())
    const code = await first.account.recoveryCode()
    await first.collection<Note>('notes').doc('a').set({ title: 'one' })
    await first.close()
    expect(relay.received.EVENT).toBeUndefined()

    const second = await open({ storage: new MemoryStorage(disk) })
    expect(await second.account.recoveryCode()).toBe(code)
    expect(titles(await second.collection<Note>('notes').all())).toEqual(['one'])
    expect(second.status.get().pending).toBe(1)
    await wait(5)
    expect(second.status.get()).toEqual({ pending: 0, connection: 'online', providers: [{ url: URL, state: 'connected' }], needsSigner: false })
    await second.close()

    const third = await open({ storage: new MemoryStorage(disk) })
    expect(third.status.get().pending).toBe(0)
    await wait(30)
    expect(relay.received.EVENT).toBe(1)
  })

  test('an edit made while the app closes is never announced as saved if it is not', async () => {
    const disk = new MemoryStorage()
    const db = await open({ storage: new MemoryStorage(disk) })
    const notes = db.collection<Note>('notes')
    const results: Promise<unknown>[] = []
    const edit = (id: string) => results.push(notes.doc(id).set({ title: id }).then(() => id, () => undefined))
    edit('a')
    const closing = db.close()
    for (let i = 0; i < 60; i++) {
      edit(`n${i}`)
      await Promise.resolve()
    }
    await closing
    edit('f')
    const saved = (await Promise.all(results)).filter((id) => id !== undefined)
    expect(saved).toContain('a')
    const reopened = await open({ storage: new MemoryStorage(disk) }, offline())
    expect(titles(await reopened.collection<Note>('notes').all())).toEqual(expect.arrayContaining(saved))
  })

  test('an edit that could not be stored is reported, and stored later', async () => {
    const disk = new MemoryStorage()
    const storage = new MemoryStorage(disk)
    const db = await open({ storage })
    const update = storage.update.bind(storage)
    storage.update = () => Promise.reject(new Error('the disk is full'))
    await expect(db.collection('notes').doc('a').set({ title: 'one' })).rejects.toThrow('the disk is full')
    storage.update = update
    await wait(10)
    expect([...(await disk.read()).keys()]).toContain('document:notes/a')
  })

  test('tabs show the changes of each other without network, and any of them can send them', async () => {
    const disk = new MemoryStorage()
    const [first, second] = [await open({ storage: new MemoryStorage(disk) }, offline()), await open({ storage: new MemoryStorage(disk) }, offline())]
    expect(await second.account.recoveryCode()).toBe(await first.account.recoveryCode())
    const shown = vi.fn()
    second.collection<Note>('notes').watch((all) => shown(titles(all)))
    await wait(1)
    await first.collection<Note>('notes').doc('a').set({ title: 'one' })
    await wait(0.1)
    expect(shown).toHaveBeenLastCalledWith(['one'])
    await second.collection<Note>('notes').doc('a').update({ title: 'two' })
    await wait(0.1)
    expect((await first.collection<Note>('notes').doc('a').get())!.data.title).toBe('two')
    await wait(30)
    expect(first.status.get().pending).toBe(1)

    await open({ storage: new MemoryStorage(disk) })
    await wait(5)
    for (const { status } of [first, second]) expect(status.get().pending).toBe(0)
    expect(relay.received.EVENT).toBe(1)
  })
})

describe('the account', () => {
  test('a recovery code brings the data to another device, and merges what it had', async () => {
    const phone = await open()
    const laptop = await open()
    await phone.collection<Note>('notes').doc('a').set({ title: 'phone' })
    await laptop.collection<Note>('notes').doc('b').set({ title: 'laptop' })
    await wait(5)
    await laptop.account.restore(` ${await phone.account.recoveryCode()}\n`)
    expect(await laptop.account.recoveryCode()).toBe(await phone.account.recoveryCode())
    await wait(20)
    for (const db of [phone, laptop]) expect(titles(await db.collection<Note>('notes').all()).sort()).toEqual(['laptop', 'phone'])
  })

  test('refuses a code with a mistake, and the key of a Nostr identity', async () => {
    const db = await open()
    const code = await db.account.recoveryCode()
    const mistaken = code.slice(0, -1) + (code.endsWith('q') ? 'p' : 'q')
    for (const wrong of [mistaken, code.slice(0, -1), nsecEncode(generateSecretKey()), '']) {
      await expect(db.account.restore(wrong)).rejects.toThrow('not a recovery code')
    }
    expect(await db.account.recoveryCode()).toBe(code)
  })

  test('the other tabs follow to the restored account', async () => {
    const disk = new MemoryStorage()
    const phone = await open()
    await phone.collection<Note>('notes').doc('a').set({ title: 'phone' })
    const tabs = [await open({ storage: new MemoryStorage(disk) }), await open({ storage: new MemoryStorage(disk) })]
    await tabs[0]!.account.restore(await phone.account.recoveryCode())
    await wait(1)
    for (const tab of tabs) expect(await tab.account.recoveryCode()).toBe(await phone.account.recoveryCode())
    await wait(20)
    await tabs[1]!.collection<Note>('notes').doc('a').update({ body: 'from a tab' })
    await wait(20)
    expect((await phone.collection<Note>('notes').doc('a').get())!.data).toEqual({ title: 'phone', body: 'from a tab' })
  })

  test('signing out clears the device and closes every tab', async () => {
    const disk = new MemoryStorage()
    const onclose = [vi.fn(), vi.fn()]
    const [first, second] = [
      await open({ storage: new MemoryStorage(disk), onclose: onclose[0]! }), await open({ storage: new MemoryStorage(disk), onclose: onclose[1]! }),
    ]
    const code = await first.account.recoveryCode()
    await first.collection('notes').doc('a').set({ a: 1 })
    await wait(20)
    await first.account.signOut()
    await wait(1)
    for (const callback of onclose) expect(callback.mock.calls).toEqual([['signed-out']])
    expect(await disk.read()).toEqual(new Map())
    await expect(first.collection('notes').doc('a').set({ a: 2 })).rejects.toThrow(ClosedError)
    await expect(second.collection('notes').doc('a').get()).rejects.toThrow(ClosedError)
    expect(() => second.collection('notes').watch(() => {})).toThrow(ClosedError)

    const next = await open({ storage: new MemoryStorage(disk) })
    expect(await next.account.recoveryCode()).not.toBe(code)
    expect(await next.collection('notes').all()).toEqual([])
  })

  test('signing out is refused while changes are on no provider, those of other tabs included', async () => {
    const disk = new MemoryStorage()
    const [first, second] = [await open({ storage: new MemoryStorage(disk) }, offline()), await open({ storage: new MemoryStorage(disk) }, offline())]
    const edit = second.collection('notes').doc('a').set({ a: 1 })
    const failure = expect(first.account.signOut()).rejects.toThrow(PendingChangesError)
    await edit
    await failure
    expect([...(await disk.read()).keys()].sort()).toEqual(['account', 'document:notes/a', 'relays'])
    await first.account.signOut({ force: true })
    expect((await disk.read()).size).toBe(0)
  })

  test('a tab that missed the sign-out brings nothing back', async () => {
    const disk = new MemoryStorage()
    const deaf = new MemoryStorage(disk)
    const onclose = vi.fn()
    const [first, second] = [await open({ storage: new MemoryStorage(disk) }), await open({ storage: deaf, onclose })]
    deaf.onchange = undefined
    await first.account.signOut()
    await expect(second.collection('notes').doc('a').set({ a: 1 })).rejects.toThrow(ClosedError)
    expect(onclose.mock.calls).toEqual([['signed-out']])
    expect(await disk.read()).toEqual(new Map())
  })

  test('when another device asked to erase everything, this one is cleared', async () => {
    const disk = new MemoryStorage()
    const onclose = vi.fn()
    const db = await open({ storage: new MemoryStorage(disk), onclose })
    await db.collection('notes').doc('a').set({ a: 1 })
    await wait(5)
    const secretKey = decodeRecoveryCode(await db.account.recoveryCode())
    const event = finalizeEvent({ kind: VANISH_KIND, created_at: Math.floor(Date.now() / 1000), tags: [['relay', URL]], content: '' }, secretKey)
    relay.stop()
    relay.events.clear()
    relay.store(event)
    relay.isUp = true
    await wait(10)
    expect(onclose.mock.calls).toEqual([['erased']])
    expect([...(await disk.read()).keys()]).toEqual(['erased'])
    expect([...relay.events.values()]).toEqual([event])
  })

  test('a code can come from another program', async () => {
    const code = encodeRecoveryCode(generateSecretKey())
    const db = await open()
    await db.account.restore(code)
    expect(await db.account.recoveryCode()).toBe(code)
  })
})

test('the status is given at once, then when it changes', async () => {
  const db = await open()
  const statuses: string[] = []
  const stop = db.status.watch(({ pending, providers }) => statuses.push(`${pending} ${providers[0]!.state}`))
  await wait(2)
  await db.collection('notes').doc('a').set({ a: 1 })
  await wait(20)
  expect(statuses).toEqual(['0 offline', '0 connected', '1 connected', '0 connected'])
  stop()
  relay.stop()
  await wait(1)
  expect(statuses).toHaveLength(4)
})

test('once closed, nothing is left running', async () => {
  const db = await open()
  db.collection('notes').watch(() => {})
  await db.collection('notes').doc('a').set({ a: 1 })
  await wait(1)
  await db.close()
  await db.close()
  await wait(60)
  expect(vi.getTimerCount()).toBe(0)
  expect(relay.sockets.size).toBe(0)
})
