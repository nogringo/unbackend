import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { open, type Database } from '../src/database.js'
import type { FileValue } from '../src/file.js'
import { MemoryStorage } from '../src/storage.js'
import { docker, freePort, hasNak, nak, serve, stopServers, type Server } from './servers.js'

const image = process.env.BLOSSOM_IMAGE
const reference: Server = {
  name: 'the reference server',
  isAvailable: image !== undefined && hasNak,
  start(port) {
    const container = docker('run', '--rm', '--detach', '--publish', `127.0.0.1:${port}:3000`, image!)
    return async () => void docker('rm', '--force', container)
  },
  async check(port) {
    if ((await fetch(`http://localhost:${port}/${'0'.repeat(64)}`)).status !== 404) throw new Error('Not ready')
  },
}

const databases = new Set<Database>()
afterEach(async () => {
  await Promise.all([...databases].map((db) => db.close()))
  databases.clear()
  await stopServers()
})

const servers = [nak('nak', ['--blossom']), reference]

for (const server of servers) describe.skipIf(!server.isAvailable)(`with ${server.name}`, () => {
  const openApp = async (providers: string[]) => {
    const db = await open({ app: 'test', providers, storage: new MemoryStorage() })
    databases.add(db)
    return db
  }
  const isSaved = (db: Database) => vi.waitFor(() => expect(db.status.get().pending).toBe(0), { timeout: 30_000, interval: 50 })
  const start = async () => {
    const [relay, files] = [await freePort(), await freePort()]
    await Promise.all([serve(nak('nak', []), relay), serve(server, files)])
    return [`ws://localhost:${relay}`, `http://localhost:${files}`] as const
  }
  const isHeld = async (url: string, { $file }: FileValue) => (await fetch(`${url}/${$file.sha256 as string}`)).status === 200
  const photoOf = (db: Database, id: string) =>
    vi.waitFor(async () => (await db.collection<{ photo: FileValue }>('notes').doc(id).get())!.data.photo, { timeout: 20_000, interval: 50 })

  test('files reach another device, and have an address if they are public', async () => {
    const providers = await start()
    const [phone, laptop] = [await openApp([...providers]), await openApp([...providers])]
    await laptop.account.restore(await phone.account.recoveryCode())
    const bytes = randomBytes(3_000_000)
    const photo = await phone.files.add(new File([bytes], 'cat.jpg', { type: 'image/jpeg' }))
    const cover = await phone.files.add(new Blob(['hello'], { type: 'text/plain' }), { public: true })
    await phone.collection('notes').doc('n1').set({ photo })
    await phone.collection('notes').doc('n2').set({ photo: cover })
    const received = await laptop.files.get(await photoOf(laptop, 'n1'))
    expect(received.type).toBe('image/jpeg')
    const hashOf = (content: Uint8Array) => createHash('sha256').update(content).digest('hex')
    expect(hashOf(new Uint8Array(await received.arrayBuffer()))).toBe(hashOf(bytes))
    await isSaved(phone)
    const answer = await fetch(phone.files.url(cover))
    expect(await answer.text()).toBe('hello')
    expect(answer.headers.get('content-type')).toContain('text/plain')
  })

  test('those of a space reach its members, and leave with it', async () => {
    const providers = await start()
    const [owner, alice] = [await openApp([...providers]), await openApp([providers[0]])]
    const space = await owner.spaces.create({ name: 'Family' })
    const joined = await alice.spaces.join(await space.invite({ role: 'editor' }))
    const files = [await joined.files.add(new Blob(['hers'])), await space.files.add(new Blob(['his']))] as const
    await joined.collection('notes').doc('n1').set({ photo: files[0] })
    await space.collection('notes').doc('n2').set({ photo: files[1] })
    for (const db of [alice, owner]) await isSaved(db)
    for (const [reader, id, expected] of [[space, 'n1', 'hers'], [joined, 'n2', 'his']] as const) {
      const photo = await vi.waitFor(async () => (await reader.collection<{ photo: FileValue }>('notes').doc(id).get())!.data.photo, { timeout: 20_000, interval: 50 })
      expect(await (await reader.files.get(photo)).text()).toBe(expected)
    }
    for (const file of files) expect(await isHeld(providers[1], file)).toBe(true)
    expect(await space.erase()).toEqual({ erased: [...providers], waiting: [] })
    for (const file of files) expect(await isHeld(providers[1], file)).toBe(false)
  })

  test('files follow a new key and a new server, and nothing is left once erased', async () => {
    const [relay, first] = await start()
    const port = await freePort()
    await serve(server, port)
    const second = `http://localhost:${port}`
    const [phone, laptop] = [await openApp([relay, first]), await openApp([relay, first])]
    const files = [await laptop.files.add(new Blob(['secret'])), await laptop.files.add(new Blob(['open to all']), { public: true })] as const
    await laptop.collection('notes').doc('n1').set({ files: [...files] })
    await isSaved(laptop)
    await laptop.account.restore(await phone.account.recoveryCode())
    await isSaved(laptop)
    await laptop.providers.set([relay, second])
    for (const file of files) await vi.waitFor(async () => expect(await isHeld(second, file)).toBe(true), { timeout: 20_000, interval: 100 })
    for (const file of files) expect(await isHeld(first, file)).toBe(true)

    const report = await laptop.account.erase()
    expect(report.waiting).toEqual([])
    expect([...report.erased].sort()).toEqual([relay, first, second].sort())
    for (const file of files) for (const url of [first, second]) expect(await isHeld(url, file)).toBe(false)
  })
})
