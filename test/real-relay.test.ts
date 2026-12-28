import { generateSecretKey } from 'nostr-tools/pure'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { dataCodec } from '../src/codec.js'
import { open, type Database } from '../src/database.js'
import { NotAnEditorError, SpaceUnavailableError } from '../src/errors.js'
import { Replica } from '../src/replica.js'
import type { Space } from '../src/space.js'
import { Clock } from '../src/stamp.js'
import { MemoryStorage } from '../src/storage.js'
import { Sync } from '../src/sync.js'
import { decodeRecoveryCode } from '../src/keys.js'
import { authenticationTo, DATA_KIND, SPACE_KIND, type NostrEvent } from '../src/nostr.js'
import { RelayConnection } from '../src/relay.js'
import { expectEncrypted } from './encrypted.js'
import { docker, freePort, nak, serve, stopServers, type Server } from './servers.js'
import { createSigner } from './signer.js'

const strfryImage = process.env.STRFRY_IMAGE

/** The defaults, but private data is only shown to its author (version 1.1.4 ignores this setting), and any limit of open files will do. */
const strfryConfig = (port: number) => `
db = "/tmp/db/"
relay {
  bind = "0.0.0.0"
  port = 7777
  nofiles = 0
  auth { enabled = true serviceUrl = "ws://localhost:${port}" restrictedReadKinds = "30078" restrictReadToInvolvedPubkey = true }
}`

const strfry: Server = {
  name: 'strfry',
  isAvailable: strfryImage !== undefined,
  start(port) {
    const script = 'mkdir /tmp/db && printf "%s" "$1" > /tmp/strfry.conf && exec /app/strfry --config=/tmp/strfry.conf relay'
    const container = docker(
      'run', '--rm', '--detach', '--publish', `127.0.0.1:${port}:7777`, '--entrypoint', 'sh', strfryImage!, '-c', script, 'sh', strfryConfig(port),
    )
    return async () => void docker('rm', '--force', container)
  },
}

const syncs = new Set<Sync>()
const databases = new Set<Database>()

afterEach(async () => {
  await Promise.all([...databases].map((db) => db.close()))
  databases.clear()
  for (const sync of syncs) sync.stop()
  syncs.clear()
  await stopServers()
})

const eventually = (check: () => void) => vi.waitFor(check, { timeout: 30_000, interval: 50 })

const servers = [nak('nak, which compares sets of events', ['--negentropy']), nak('nak, which only sends pages', []), strfry]

for (const server of servers) describe.skipIf(!server.isAvailable)(`with ${server.name}`, () => {
  const secretKey = generateSecretKey()

  const device = (port: number, { keys = [secretKey], now = Date.now } = {}) => {
    const replica = new Replica({ codecs: keys.map(dataCodec), clock: new Clock(undefined, now), now })
    const sync = new Sync({ source: replica, relays: [`ws://localhost:${port}`], random: () => 0 })
    syncs.add(sync)
    sync.start()
    return { replica, sync }
  }

  test('devices exchange their edits, and give them back to a relay that lost everything', async () => {
    const port = await freePort()
    const stop = await serve(server, port)
    const [phone, laptop] = [device(port), device(port)]
    phone.replica.set('notes', 'n1', { title: 'Groceries', body: '' })
    await eventually(() => expect(laptop.replica.get('notes', 'n1')).toEqual({ title: 'Groceries', body: '' }))

    phone.replica.update('notes', 'n1', { title: 'Food' })
    laptop.replica.update('notes', 'n1', { body: 'Milk' })
    for (const { replica } of [phone, laptop]) await eventually(() => expect(replica.get('notes', 'n1')).toEqual({ title: 'Food', body: 'Milk' }))

    await stop()
    await eventually(() => expect(phone.sync.status.providers[0]!.state).toBe('offline'))
    phone.replica.set('notes', 'n2', { title: 'Offline' })
    await serve(server, port)
    const tablet = device(port)
    await eventually(() => {
      expect(tablet.replica.get('notes', 'n1')).toEqual({ title: 'Food', body: 'Milk' })
      expect(tablet.replica.get('notes', 'n2')).toEqual({ title: 'Offline' })
      expect(phone.sync.status.pending).toBe(0)
    })
  })

  test('the largest document and one that did not change for years are accepted', async () => {
    const port = await freePort()
    await serve(server, port)
    let now = () => Date.now() - 4 * 365 * 86_400_000
    const phone = device(port, { now: () => now() })
    phone.replica.set('notes', 'old', { a: 1 })
    phone.replica.set('notes', 'large', { a: '"'.repeat(20_380) })
    phone.replica.events()
    now = Date.now
    await eventually(() => expect(phone.sync.status).toMatchObject({ pending: 0, providers: [{ state: 'connected' }] }))
    const laptop = device(port)
    await eventually(() => expect(laptop.replica.states('notes')).toHaveLength(2))
  })

  test('the documents under a former key are read', async () => {
    const port = await freePort()
    await serve(server, port)
    const formerKey = generateSecretKey()
    device(port, { keys: [formerKey] }).replica.set('notes', 'n1', { a: 1 })
    const phone = device(port, { keys: [secretKey, formerKey] })
    phone.replica.set('notes', 'n1', { b: 2 })
    const laptop = device(port)
    await eventually(() => expect(laptop.replica.get('notes', 'n1')).toEqual({ a: 1, b: 2 }))
  })

  test('a device that comes back after thousands of edits gets them all', async () => {
    const port = await freePort()
    await serve(server, port)
    const phone = device(port)
    const laptop = device(port)
    for (let i = 0; i < 2000; i++) phone.replica.set('notes', `n${i}`, { i })
    await eventually(() => expect(laptop.replica.states('notes')).toHaveLength(2000))
    laptop.sync.stop()
    for (let i = 0; i < 2000; i += 40) phone.replica.update('notes', `n${i}`, { edited: true })
    for (let i = 1; i < 2000; i += 40) laptop.replica.update('notes', `n${i}`, { edited: true })
    await eventually(() => expect(phone.sync.status.pending).toBe(0))
    laptop.sync.start()
    const edited = ({ replica }: typeof phone) => replica.states('notes').filter(({ fields }) => fields.has('edited')).length
    for (const one of [laptop, phone]) await eventually(() => expect(edited(one)).toBe(100))
    await eventually(() => expect(laptop.sync.status).toMatchObject({ pending: 0, providers: [{ state: 'connected' }] }))
  })

  describe('an account', () => {
    let urls: string[]
    beforeEach(async () => {
      const ports = [await freePort(), await freePort()]
      await Promise.all(ports.map((port) => serve(server, port)))
      urls = ports.map((port) => `ws://localhost:${port}`)
    })

    const openApp = async (providers: string[], onclose = (_reason: string) => {}) => {
      const db = await open({ app: 'test', providers, storage: new MemoryStorage(), onclose })
      databases.add(db)
      return db
    }
    const count = async (db: Database) => (await db.collection('notes').all()).length
    const isSaved = (db: Database) => eventually(() => expect(db.status.get()).toMatchObject({ pending: 0, needsSigner: false }))
    /** What the relay shows to the author. */
    const held = async (url: string, author: string, sign: (event: ReturnType<typeof authenticationTo>) => NostrEvent | Promise<NostrEvent>) => {
      const connection = await RelayConnection.open(url, WebSocket)
      connection.prove = async (challenge) => sign(authenticationTo(url, challenge, Date.now()))
      const events = await connection.readAsAuthor(() => connection.request({ kinds: [DATA_KIND], authors: [author] }))
      connection.close()
      return events.length
    }

    test('moves to another provider, where a new device follows', async () => {
      const [first, second] = urls as [string, string]
      const phone = await openApp([first])
      for (let i = 0; i < 150; i++) void phone.collection('notes').add({ i })
      await isSaved(phone)
      await phone.providers.set([second])
      await isSaved(phone)
      const laptop = await openApp([first])
      await laptop.account.restore(await phone.account.recoveryCode())
      await vi.waitFor(async () => expect(await count(laptop)).toBe(150), { timeout: 30_000 })
      expect(laptop.providers.get()).toEqual([second])
    })

    test('comes back with an identity, and leaves nothing once erased', async () => {
      const signer = createSigner()
      const onclose = vi.fn()
      const [phone, laptop] = [await openApp(urls, onclose), await openApp(urls)]
      for (let i = 0; i < 150; i++) void phone.collection('notes').add({ i })
      await phone.account.connect(signer)
      await isSaved(phone)
      await laptop.collection('notes').add({ i: 150 })
      await isSaved(laptop)
      const former = dataCodec(decodeRecoveryCode(await laptop.account.recoveryCode()))
      await laptop.account.connect(signer)
      for (const db of [phone, laptop]) await vi.waitFor(async () => expect(await count(db)).toBe(151), { timeout: 30_000 })
      for (const db of [phone, laptop]) await isSaved(db)

      const codec = dataCodec(decodeRecoveryCode(await phone.account.recoveryCode()))
      const left = () => Promise.all(urls.flatMap((url) => [held(url, codec.author!, codec.sign!), held(url, former.author!, former.sign!), held(url, signer.pubkey, signer.signEvent)]))
      // The changes are safe with the first relay that has them: the other one can be late, or miss what a former key sent.
      await vi.waitFor(async () => expect(await left()).toEqual([151, expect.any(Number), 1, 151, expect.any(Number), 1]), { timeout: 30_000 })
      const [, first, , , second] = await left()
      expect(first! + second!).toBeGreaterThan(0)
      expect(await laptop.account.erase()).toEqual({ erased: urls, waiting: [] })
      await eventually(() => expect(onclose).toHaveBeenCalledWith('erased'))
      expect(await left()).toEqual([0, 0, 0, 0, 0, 0])

      const tablet = await openApp(urls)
      await tablet.account.connect(signer)
      expect(await count(tablet)).toBe(0)
    })
  })

  describe('a space', () => {
    let urls: string[]
    beforeEach(async () => {
      const ports = [await freePort(), await freePort()]
      await Promise.all(ports.map((port) => serve(server, port)))
      urls = ports.map((port) => `ws://localhost:${port}`)
    })

    const openApp = async (providers = urls) => {
      const db = await open({ app: 'test', providers, storage: new MemoryStorage() })
      databases.add(db)
      return db
    }
    const isSaved = (space: Space) => eventually(() => expect(space.status.get().pending).toBe(0))
    const shows = (space: Space, id: string, expected: object | undefined) =>
      vi.waitFor(async () => expect((await space.collection('notes').doc(id).get())?.data).toEqual(expected), { timeout: 30_000, interval: 50 })
    const held = async (url: string) => {
      const connection = await RelayConnection.open(url, WebSocket)
      const events = await connection.request({ kinds: [SPACE_KIND] })
      connection.close()
      return events
    }

    test('is shared, moves to another provider, loses a member and is erased', async () => {
      const [first, second] = urls as [string, string]
      const [owner, alice, bob] = [await openApp([first]), await openApp([first]), await openApp([first])]
      const space = await owner.spaces.create({ name: 'Family' })
      for (let i = 0; i < 600; i++) void space.collection('notes').doc(`n${i}`).set({ i })
      const [hers, his] = [await space.invite({ name: 'Alice', role: 'editor' }), await space.invite({ name: 'Bob' })]
      await isSaved(space)
      const [joined, viewed] = [await alice.spaces.join(hers), await bob.spaces.join(his)]
      for (const other of [joined, viewed]) await vi.waitFor(async () => expect(await other.collection('notes').all()).toHaveLength(600), { timeout: 30_000 })
      await joined.collection('notes').doc('n1').update({ text: 'hers' })
      for (const other of [space, viewed]) await shows(other, 'n1', { i: 1, text: 'hers' })
      await expect(viewed.collection('notes').doc('n1').delete()).rejects.toThrow(NotAnEditorError)
      expectEncrypted(await held(first))

      const laptop = await openApp([first])
      await laptop.account.restore(await owner.account.recoveryCode())
      await vi.waitFor(async () => expect(await laptop.spaces.all()).toHaveLength(1), { timeout: 30_000 })
      const [found] = await laptop.spaces.all()
      await shows(found!, 'n1', { i: 1, text: 'hers' })
      await found!.providers.set([second])
      for (const other of [space, joined, viewed]) await eventually(() => expect(other.providers.get()).toEqual([second]))
      await isSaved(found!)
      expect((await held(second)).length).toBeGreaterThan(0)

      const { id } = (await space.members.all()).find(({ name }) => name === 'Alice')!
      await space.members.remove(id)
      await eventually(() => expect(joined.state).toBe('removed'))
      await space.collection('notes').doc('n2').update({ text: 'secret' })
      await shows(viewed, 'n2', { i: 2, text: 'secret' })
      expect((await joined.collection('notes').doc('n2').get())!.data).toEqual({ i: 2 })

      await isSaved(space)
      const report = await space.erase()
      expect(report.waiting).toEqual([])
      expect([...report.erased].sort()).toEqual([...urls].sort())
      for (const url of urls) expect(await held(url)).toEqual([])
      await vi.waitFor(async () => expect(await laptop.spaces.all()).toEqual([]), { timeout: 30_000 })
      await eventually(() => expect(viewed.state).toBe('closed'))
      await expect(bob.spaces.join(his)).rejects.toMatchObject({ reason: 'erased' })
    })

    test('is read by anyone if it is public', async () => {
      const [owner, visitor] = [await openApp(), await openApp()]
      const blog = await owner.spaces.create({ name: 'My blog', public: true })
      for (let i = 0; i < 600; i++) void blog.collection('notes').doc(`n${i}`).set({ i })
      await blog.collection('drafts').doc('d1').set({ title: 'Later' })
      await isSaved(blog)
      const address = blog.address!
      const visited = await visitor.spaces.open(address)
      expect([visited.name, visited.role]).toEqual(['My blog', null])
      await shows(visited, 'n1', { i: 1 })
      expect(await visited.collection('notes').all()).toHaveLength(600)
      expect(await visited.collection('notes').doc('nothing').get()).toBeNull()

      const seen = vi.fn()
      visited.collection('notes').doc('n1').watch((note) => seen(note?.data))
      await blog.collection('notes').doc('n1').update({ text: 'new' })
      await eventually(() => expect(seen).toHaveBeenLastCalledWith({ i: 1, text: 'new' }))
      await isSaved(blog)
      expect((await blog.erase()).waiting).toEqual([])
      for (const url of urls) expect(await held(url)).toEqual([])
      const other = await openApp()
      await expect(other.spaces.open(address)).rejects.toThrow(SpaceUnavailableError)
    })
  })
})
